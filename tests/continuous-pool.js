import assert from 'node:assert/strict';
import { warmPeers } from './candidate-engines.js';
import { localWorker } from './local-worker.js';

export async function continuousPool(t, args, reuse = true, sizes = [1, 3], options) {
  const { admin, post, session, dispose } = await localWorker('continuous', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Continuous', language: 'python' });
  const users = await Promise.all(Array.from({ length: 7 }, (_, i) => session(project, 'member', i)));
  const arenas = [];
  for (const count of sizes) {
    const problem = {
      type: 'standard',
      title: `Square ${count}`,
      code: `Square${count}`,
      policy: 'local',
      statement: 'Print the square.',
      timeMs: 3000,
      cases: [3, 5, 7]
        .slice(0, count)
        .map((n) => ({ tier: 'official', input: `${n}`, expected: `${n * n}` })),
    };
    const draft = await api('draft', { project, problem });
    const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
    arenas[count] = (await api('arena', { version, title: problem.title, limit: 12 })).id;
  }
  const peers = await warmPeers(t, args, options);
  const nodes = await Promise.all(
    peers.map(async (peer) => {
      const { id, token } = await api('access', { project, name: peer.name, role: 'runner', trusted: true });
      const headers = { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' };
      const send = (op, input, status) => post({ headers }, op, input, status);
      return {
        id,
        peer,
        name: peer.name,
        send,
        claim(startup, pressure) {
          if (startup) headers['X-Forge-Startup'] = startup;
          else delete headers['X-Forge-Startup'];
          if (pressure) headers['X-Forge-Pressure'] = pressure;
          else delete headers['X-Forge-Pressure'];
          return send('claim', peer.hello);
        },
        async judge(task, { startups, expected = 'ok', beforeResult } = {}) {
          const { token, job, index } = task;
          const ticket = { token, job, index };
          const { pythonChecked, ...baseline } = task;
          if (pythonChecked) {
            assert.deepEqual(pythonChecked, {
              job,
              sourceHash: task.sourceHash,
              environment: peer.hello.environment,
            });
          }
          const [report, trace, resident] = await peer.run(reuse ? task : baseline, () =>
            send('heartbeat', ticket),
          );
          if (beforeResult) await beforeResult();
          const { state } = await send('result', { ...ticket, report });
          const warm = await peer.exchange({ state });
          if (warm) headers['X-Forge-Warm'] = warm;
          else delete headers['X-Forge-Warm'];
          if (report.status === 'infra')
            t.diagnostic(JSON.stringify({ node: peer.name, trace, diagnostic: report.diagnostic }));
          assert.equal(report.status, expected, `${peer.name}: ${report.status}`);
          assert.ok(trace.every((s) => s.ready));
          if (startups) for (const sample of trace) startups.push(sample.startupMs);
          if (expected === 'compile') {
            assert.deepEqual(
              trace.map((s) => s.mode),
              ['build'],
            );
            assert.equal(resident, false);
            assert.equal(pythonChecked, undefined);
            return 'built';
          }
          assert.deepEqual(
            trace.map((s) => s.mode),
            trace.length === 2 ? ['build', 'run'] : ['run'],
          );
          if (!resident) {
            assert.ok(reuse && pythonChecked);
            assert.equal(trace.length, 1);
            assert.ok(!warm.split(':').includes(job));
            return 'shared';
          }
          return trace.length === 1 ? 'local' : 'built';
        },
      };
    }),
  );
  const jobs = new Map();
  async function submit(user, count, variant, answer) {
    const code =
      answer ??
      `# ${user}/${variant}\n${count === 3 ? 'import time; time.sleep(0.7)\n' : ''}print(int(input())**2)`;
    const job = await post(users[user], 'submit', {
      arena: arenas[count],
      language: 'python',
      files: { 'main.py': code },
    });
    jobs.set(job.id, { user, count, code, created: job.created });
    return job.id;
  }
  const poll = (id) => api('job', { id, poll: true });
  return { nodes, jobs, submit, poll };
}
