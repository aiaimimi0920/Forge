// Real local Docker and isolated workerd/D1/R2. Two identities on the same host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judge, judgeWithSlowStarts, judgeWithStartupStall } from './docker-judge.js';
import { localWorker } from './local-worker.js';

test('a slow sandbox can hand off, but a slow answer cannot', async (t) => {
  const { post, admin, session, dispose } = await localWorker('deadline', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Deadlines', language: 'python' });
  const user = await session(project, 'member', 0);
  async function runner(name) {
    const { id, token } = await api('access', { project, name, role: 'runner', trusted: true });
    const peer = { headers: { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' } };
    return {
      id,
      claim: (startup) =>
        post(startup ? { headers: { ...peer.headers, 'X-Forge-Startup': startup } } : peer, 'claim', {
          environment: 'desktop',
          profiles: ['standard'],
        }),
      finish: ({ job, index, token }, report, status = 200) =>
        post(peer, 'result', { job, index, token, report }, status),
    };
  }
  const first = await runner('First');
  const second = await runner('Second');
  const draft = await api('draft', {
    project,
    problem: {
      title: 'Square',
      code: 'Square',
      type: 'standard',
      statement: 'Square an integer.',
      timeMs: 1000,
      cases: [{ tier: 'official', input: '7', expected: '49' }],
    },
  });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: 'Deadlines', limit: 2 });
  const submit = (code) => post(user, 'submit', { arena, language: 'python', files: { 'main.py': code } });
  const poll = (id) => api('job', { id, poll: true });
  const answer = 'print(int(input())**2)';
  assert.equal(await second.claim(), null);
  const good = await submit(answer);
  const original = await first.claim();
  assert.equal(original.job, good.id);
  assert.equal(original.problem.timeMs, 1000);
  const stalled = await judgeWithStartupStall(original);
  t.diagnostic(`delayed supervisor: ${stalled.status}`);
  assert.equal(stalled.status, 'infra');
  assert.equal(stalled.diagnostic, 'sandbox startup deadline exceeded');
  assert.deepEqual(await first.finish(original, stalled), { retry: true });
  assert.equal((await poll(good.id)).completed, 0);
  assert.equal(await first.claim(), null);
  const retry = await second.claim();
  assert.equal(retry.job, good.id);
  assert.equal(retry.index, original.index);
  assert.deepEqual(retry.source, original.source);
  assert.deepEqual(retry.test, original.test);
  const recovered = await judge(retry);
  assert.equal(recovered.status, 'ok');
  await second.finish(retry, recovered);
  await first.finish(original, stalled, 409);
  const done = await poll(good.id);
  assert.equal(done.state, 'done');
  assert.equal(done.dispatch.nodes.find((n) => n.id === first.id).startupTimeouts, 1);
  assert.equal(done.dispatch.nodes.find((n) => n.id === second.id).startupTimeouts, undefined);
  assert.deepEqual(done.dispatch.handoffs, [{ from: first.id, to: second.id, reason: 'infra', count: 1 }]);

  const slow = await submit(`import time; time.sleep(3)\n${answer}`);
  const task = await first.claim();
  assert.equal(task.job, slow.id);
  const report = await judge(task);
  assert.equal(report.status, 'timeout');
  assert.equal(report.diagnostic, 'program time limit exceeded');
  await first.finish(task, report);
  const failed = await poll(slow.id);
  assert.deepEqual([failed.state, failed.failure, failed.completed], ['failed', 'timeout', 1]);
  assert.equal(failed.dispatch.nodes[0].startupTimeouts, undefined);
  assert.equal(await second.claim(), null);
  assert.deepEqual(
    (await post(user, 'board', { id: arena })).rows.map((row) => row.id),
    [good.id],
  );
  t.diagnostic(`recovered in ${Math.ceil(recovered.ms)} ms guest time; slow answer: timeout, no retry`);

  const round = await api('arena', { version, title: 'Container startup', limit: 2 });
  const again = () =>
    post(user, 'submit', { arena: round.id, language: 'python', files: { 'main.py': answer } });
  const baseline = await again();
  const warmup = await first.claim();
  assert.equal(warmup.job, baseline.id);
  const [passed, hint] = await judgeWithSlowStarts(warmup);
  assert.equal(passed.status, 'ok');
  await first.finish(warmup, passed);
  assert.equal(await second.claim(), null);
  const fresh = await again();
  assert.equal(await first.claim(hint), null);
  const nodes = (await api('workspace', { project, includeRunners: true })).runners;
  const startup = nodes.find((n) => n.id === first.id).inventory.startup;
  assert.equal(startup.count, 2);
  assert.equal(startup.delayed, true);
  const normal = await second.claim();
  assert.equal(normal.job, fresh.id);
  assert.equal(normal.problem.timeMs, 1000);
  const result = await judge(normal);
  assert.equal(result.status, 'ok');
  await second.finish(normal, result);
  const complete = await poll(fresh.id);
  assert.equal(complete.state, 'done');
  assert.deepEqual(complete.dispatch.handoffs, []);
  t.diagnostic(`startup ${hint} ms; guest ${passed.ms} ms; peer completed next submission without retry`);
});
