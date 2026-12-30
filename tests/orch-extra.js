import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { controller } from '../../Orchestrator/apps/orch-compute/controller.js';

export async function exerciseExtra({ policies, api, admin, user, project, post, base, units, leader }) {
  const events = [],
    started = [],
    submitted = [];
  let interrupt = false;
  const exchange = async (x) => {
    const reply = await post('/api/orch', x);
    if (x.op === 'begin') started.push({ node: x.node, step: reply.resume?.step });
    if (x.op === 'progress' && interrupt) {
      interrupt = false;
      throw Error('lost after checkpoint commit');
    }
    return reply;
  };
  const hub = async (path, body) => {
    const r = await api(path, body);
    if (body?.action === 'submit') submitted.push(r.task.task_id);
    return r;
  };
  const c = controller({ policies, leader }, hub, exchange, (e) => events.push(e));
  async function submit(problem, solution) {
    const draft = await admin('/api/draft', { project, problem });
    const version = await admin('/api/publish', { id: draft.id, rev: draft.rev });
    const { id: arena } = await admin('/api/arena', { version: version.id, title: problem.title });
    return (await user('/api/submit', { arena, ...solution })).id;
  }
  async function finish(id) {
    const until = Date.now() + 100000;
    for (;;) {
      assert.ok(Date.now() < until, 'execution deadline');
      const { pending, running } = await c.tick();
      if (!pending && !running) break;
      await c.idle(250);
    }
    const r = await admin('/api/job', { id, poll: true });
    assert.equal(r.state, 'done', r.failure);
    return r;
  }
  const standard = {
    title: 'Test',
    type: 'standard',
    statement: 'double',
    cases: [{ tier: 'official', input: '3', expected: '6' }],
  };
  const cpp = {
    language: 'cpp',
    files: {
      'main.cpp':
        '#include <iostream>\nint main(){int i;std::cin>>i;std::cout<<2*i;}\n//' +
        randomBytes(19000).toString('base64url'),
    },
  };
  const native = await submit(
    {
      ...standard,
      code: 'Native',
      languages: ['cpp'],
      node: units[0].id,
      cases: [...standard.cases, { tier: 'official', input: '5', expected: '10' }],
    },
    cpp,
  );
  await finish(native);
  assert.deepEqual(
    events.filter((e) => e.job === native).map((e) => [e.hit, e.blocks > 1]),
    [
      [false, true],
      [true, true],
    ],
  );
  const [problem, solution] = JSON.parse(
    execFileSync(
      'python',
      [
        '-B',
        '-X',
        'utf8',
        '-c',
        'import json;from examples.extra import interactive as i;print(json.dumps([i[0](5),i[2]]))',
      ],
      { cwd: base },
    ),
  );
  await finish(await submit(problem, solution));
  const segmented = {
    language: 'python',
    files: {
      'main.py': `import json
q=json.loads(input())
print(json.dumps({'checkpoint':q['input']} if q['step']==0 else {'output':str(int(q['state'])*2)}))`,
    },
  };
  interrupt = true;
  started.length = 0;
  const id = await submit({ ...standard, code: 'Resume', steps: 2 }, segmented);
  await finish(id);
  assert.deepEqual(
    started.map((x) => x.step),
    [undefined, 1],
  );
  if (policies.length > 1) assert.notEqual(started[0].node, started[1].node);
  assert.deepEqual(
    events.filter((e) => e.job === id && e.status).map((e) => e.status),
    ['infra', 'ok'],
  );
  const cancel = await submit({ ...standard, code: 'Cancel' }, segmented);
  const manual = controller(
    { leader, policies: policies.map((p) => ({ ...p, approveEvaluator: false })) },
    hub,
    exchange,
  );
  const before = submitted.length;
  await manual.tick();
  for (let i = 0; i < 50 && submitted.length === before; i++) await delay(100);
  assert.equal(submitted.length, before + 1);
  const path = '/v1/tasks/' + submitted.at(-1);
  assert.equal((await api(path)).state, 'awaiting_approval');
  await admin('/api/cancel', { id: cancel });
  await manual.tick();
  await manual.drain();
  assert.equal((await api(path)).state, 'cancelled');
  console.log(
    'PASS pinned C++ split transfer + binary hit, interactive, interrupted checkpoint + resume, approval cancellation',
  );
}
