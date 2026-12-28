// Fixed source, varying parameters. Only the local build identity changes between arms.
import assert from 'node:assert/strict';
import test from 'node:test';
import { warmPeers } from './candidate-engines.js';
import { localWorker } from './local-worker.js';

const args = process.argv.slice(2);
const defaults = args.at(-1) === '--defaults';
if (defaults) args.pop();
const files = {
  'main.py': `import json, os
seed = json.loads(os.environ['FORGE_PARAMS'])${defaults ? ".get('seed', 0)" : "['seed']"}
print(int(input()) ** 2 + (seed // 10) % 2)`,
};

async function trial(t, enabled) {
  const { admin, post, session, dispose } = await localWorker('params', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Parameter trials', language: 'python' });
  const problem = {
    type: 'standard',
    code: 'Square',
    title: 'Square',
    policy: 'local',
    statement: 'Print the square.',
    timeMs: 3000,
    cases: [{ tier: 'official', input: '5', expected: '25' }],
  };
  const draft = await api('draft', { project, problem });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: problem.title, limit: 3 });
  const peers = await warmPeers(t, args, {
    legacyParams: !enabled && !defaults,
    splitDefaults: !enabled && defaults,
  });
  const nodes = [];
  for (const [i, peer] of peers.entries()) {
    const { token } = await api('access', { project, name: peer.name, role: 'runner', trusted: true });
    const headers = { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' };
    const send = (op, data) => post({ headers }, op, data);
    nodes.push({ peer, send, user: await session(project, 'member', i), ms: 0, modes: [] });
  }
  const hashes = new Set();
  for (const round of [0, 1, 2]) {
    const jobs = new Map();
    for (const [i, { user }] of nodes.entries()) {
      const params = defaults && round !== 1 ? {} : { seed: 10 * round + i };
      const { id } = await post(user, 'submit', { arena, language: 'python', files, params });
      jobs.set(id, params);
    }
    const expected = round === 1 ? 'wrong' : 'ok';
    await Promise.all(
      nodes.map(async (node) => {
        const { peer, send } = node;
        const task = await send('claim', peer.hello);
        const { job, index, token, sourceHash } = task;
        assert.equal(task.leaseSeconds, 45);
        assert.equal(task.pythonChecked, undefined);
        assert.deepEqual(task.source, { language: 'python', files, params: jobs.get(job) });
        assert.ok(jobs.delete(job));
        hashes.add(sourceHash);
        const ticket = { job, index, token };
        const start = performance.now();
        const [report, trace, resident] = await peer.run(task, () => send('heartbeat', ticket));
        node.ms += Math.round(performance.now() - start);
        if (report.status === 'infra')
          t.diagnostic(JSON.stringify({ node: peer.name, round, trace, diagnostic: report.diagnostic }));
        const { state } = await send('result', { ...ticket, report });
        assert.equal(await peer.exchange({ state }), '');
        assert.equal(report.status, expected, `${peer.name}: ${report.status}`);
        assert.equal(state, expected === 'wrong' ? 'failed' : 'done');
        assert.equal(resident, true);
        assert.ok(trace.every((s) => s.ready));
        const modes = trace.map((s) => s.mode);
        const hit = round > 0 && (enabled || (defaults && round === 2));
        assert.deepEqual(modes, hit ? ['run'] : ['build', 'run']);
        node.modes.push(...modes);
        const result = await api('job', { id: job, poll: true });
        assert.equal(result.state, state);
        assert.deepEqual(result.dispatch.handoffs, []);
      }),
    );
    assert.equal(jobs.size, 0);
  }
  assert.equal(hashes.size, defaults ? 4 : 9);
  const stats = nodes.map(({ peer, ms, modes }) => ({ name: peer.name, ms, modes }));
  t.diagnostic(JSON.stringify({ defaults, enabled, stats }));
}

test('three engines: fresh runtime parameters on every cached build', async (t) => {
  for (const enabled of [false, true, true, false]) {
    await t.test(enabled ? 'reuse' : 'baseline', (t) => trial(t, enabled));
  }
});
