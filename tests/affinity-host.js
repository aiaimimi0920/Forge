// Isolated Worker and three live candidate processes. Each arm starts cold.
import assert from 'node:assert/strict';
import test from 'node:test';
import { warmPeers } from './candidate-engines.js';
import { localWorker } from './local-worker.js';

test('three entrants: cyclic polling with and without warm claims', async (t) => {
  const { admin, post, session, dispose } = await localWorker('affinity', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Warm pool', language: 'cpp' });
  const users = [],
    nodes = [];
  for (const i of [0, 1, 2]) {
    users.push(await session(project, 'member', i));
    const { token } = await api('access', { project, name: `peer-${i}`, role: 'runner', trusted: true });
    nodes.push({ headers: { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' } });
  }
  const problem = {
    type: 'standard',
    title: 'Square',
    code: 'Square',
    policy: 'local',
    statement: 'Print the square.',
    timeMs: 3000,
    cases: [3, 7].map((n) => ({ tier: 'official', input: `${n}`, expected: `${n * n}` })),
  };
  const draft = await api('draft', { project, problem });
  const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
  const { id: arena } = await api('arena', { version, title: problem.title, limit: 10 });

  async function trial(t, enabled) {
    const peers = await warmPeers(t, process.argv.slice(2));
    const ids = [];
    for (const [i, user] of users.entries()) {
      const main = `#include <cstdio>\nint main(){int x; if(scanf("%d",&x)==1) printf("%d",x*x+${i}-${i});}`;
      const job = await post(user, 'submit', { arena, language: 'cpp', files: { 'main.cpp': main } });
      ids.push(job.id);
      delete nodes[i].headers['X-Forge-Warm'];
    }
    const start = performance.now();
    const stats = [];
    for (const [round, order] of [
      [0, 1, 2],
      [1, 2, 0],
    ].entries()) {
      const began = performance.now();
      const tasks = [];
      for (const i of order) {
        const task = await post(nodes[i], 'claim', { environment: peers[i].name, profiles: ['standard'] });
        assert.equal(task?.index, round);
        assert.equal(task.leaseSeconds, 45);
        tasks[i] = task;
      }
      const owners = tasks.map((task) => ids.indexOf(task.job));
      assert.deepEqual(owners, round && !enabled ? [2, 0, 1] : [0, 1, 2]);
      const counts = await Promise.all(
        peers.map(async ({ exchange, name }, i) => {
          const { token, job, index } = tasks[i];
          const [report, trace] = await peers[i].run(tasks[i], () =>
            post(nodes[i], 'heartbeat', { token, job, index }),
          );
          const { state } = await post(nodes[i], 'result', { token, job, index, report });
          const warm = await exchange({ state });
          assert.equal(report.status, 'ok', `${name}: ${report.status}`);
          assert.equal(state, round ? 'done' : 'running');
          assert.ok(trace.every((s) => s.ready));
          assert.deepEqual(
            trace.map((s) => s.mode),
            round && enabled ? ['run'] : ['build', 'run'],
          );
          if (!round) {
            assert.equal(warm, job);
            if (enabled) nodes[i].headers['X-Forge-Warm'] = warm;
          } else if (enabled) assert.equal(warm, '');
          return trace.length - 1;
        }),
      );
      stats.push({
        owners,
        builds: counts.reduce((a, b) => a + b),
        ms: Math.round(performance.now() - began),
      });
    }
    const elapsed = Math.round(performance.now() - start);
    for (const id of ids) {
      const result = await api('job', { id, poll: true });
      assert.equal(result.state, 'done');
      assert.equal(result.completed, 2);
      assert.deepEqual(result.dispatch.handoffs, []);
      assert.equal(result.execution.nodes, enabled ? 1 : 2);
    }
    t.diagnostic(JSON.stringify({ enabled, elapsed, stats }));
  }
  for (const enabled of [false, true, true, false]) {
    await t.test(enabled ? 'warm' : 'baseline', (t) => trial(t, enabled));
  }
});
