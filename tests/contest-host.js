// A local workerd control plane and three independent, previously enrolled Docker engines.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { localWorker } from './local-worker.js';
import { engines } from './tri-engines.js';

const ticket = ({ job, index, token }) => ({ job, index, token });
const cases = [3, 5, 7].map((n) => ({ tier: 'official', input: String(n), expected: String(n * n) }));
const count = 12;

test('simultaneous contest entries, distributed judging, lost final reply and stable ties', async (t) => {
  const peers = await engines(process.argv.slice(2));
  const { post, request, session, admin, dispose } = await localWorker('contest', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Synthetic race', language: 'python' });
  const nodes = [];
  for (const { name } of peers) {
    const { token, id } = await api('access', { project, name, role: 'runner', trusted: true });
    nodes.push({ id, headers: { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' } });
  }
  const users = await Promise.all(Array.from({ length: count }, (_, i) => session(project, 'member', i)));
  const d = await api('draft', {
    project,
    problem: {
      title: 'Square',
      code: 'Square',
      statement: 'Square an integer.',
      type: 'standard',
      policy: 'local',
      cases,
    },
  });
  const v = await api('publish', { id: d.id, rev: d.rev });
  const { id: arena } = await api('arena', { version: v.id, title: 'Race', limit: 1 });
  const submit = (i) =>
    request(users[i], 'submit', {
      arena,
      language: 'python',
      files: { 'main.py': `# entrant ${i}\nprint(int(input())**2)` },
    });
  const start = performance.now();
  const responses = await Promise.all([
    ...users.map((_, i) => submit(i)),
    ...Array.from({ length: 7 }, () => submit(0)),
  ]);
  const duration = Math.round(performance.now() - start);
  const jobs = responses.filter((r) => r.status === 200).map((r) => r.result);
  assert.equal(jobs.length, count);
  assert.deepEqual(
    responses.filter((r) => r.status !== 200).map((r) => r.status),
    Array(7).fill(429),
  );
  assert.deepEqual(new Set(jobs.map((j) => j.owner)), new Set(users.map((u) => u.id)));
  const board = () => post(users[0], 'board', { id: arena });
  assert.deepEqual((await board()).rows, []);
  for (const user of users) {
    const ws = await post(user, 'workspace', { project });
    assert.equal(ws.arenas[0].submissions, 1);
    assert.deepEqual(
      ws.jobs.map((j) => j.owner),
      [user.id],
    );
  }
  await post(users[0], 'source', { id: jobs.find((j) => j.owner !== users[0].id).id }, 403);
  t.diagnostic(
    `${count} entrants, 19 simultaneous requests in ${duration} ms; 12 accepted, 7 quota rejections`,
  );

  const claim = (i) => post(nodes[i], 'claim', { environment: peers[i].name, profiles: ['standard'] });
  const result = (i, task, report, status) => post(nodes[i], 'result', { ...ticket(task), report }, status);
  const timings = peers.map(() => ({ count: 0, maxWallMs: 0, maxGuestMs: 0 }));
  async function evaluate(i, task, wave) {
    const start = performance.now();
    const report = await peers[i].judge(task);
    const wall = Math.round(performance.now() - start);
    // Wall time includes SSH, image/daemon checks and Docker start/stop; it is
    // not the contestant's runtime. Never log the task, source or diagnostic.
    assert.equal(
      report.status,
      'ok',
      `${peers[i].name} wave ${wave}: ${report.status}, wall ${wall} ms, limit ${task.problem.timeMs} ms`,
    );
    const stats = timings[i];
    stats.count++;
    stats.maxWallMs = Math.max(stats.maxWallMs, wall);
    stats.maxGuestMs = Math.max(stats.maxGuestMs, Math.ceil(report.ms));
    return report;
  }
  const seen = new Set();
  let lost, late, issued;
  for (let round = 0; round < count; round++) {
    const tasks = await Promise.all([0, 1, 2].map(claim));
    if (round === 0) assert.equal(new Set(tasks.map((task) => task.job)).size, 3);
    issued = performance.now();
    await Promise.all(
      tasks.map(async (task, i) => {
        assert.equal(task.leaseSeconds, 45);
        const key = task.job + ':' + task.index;
        assert(!seen.has(key));
        seen.add(key);
        const owner = jobs.find((j) => j.id === task.job).owner;
        const entrant = users.findIndex((u) => u.id === owner);
        assert.equal(task.source.files['main.py'], `# entrant ${entrant}\nprint(int(input())**2)`);
        const report = await evaluate(i, task, round + 1);
        if (round === count - 1 && i === 2) {
          lost = task;
          late = report;
        } else await result(i, task, report);
      }),
    );
    if (round === 3) assert.equal(new Set([...seen].map((s) => s.split(':')[0])).size, count);
  }
  assert.equal(seen.size, count * cases.length);
  assert.equal((await board()).rows.length, count - 1);
  assert.equal(await claim(1), null);
  const poll = { id: lost.job, poll: true };
  const dispatch = async () => (await api('job', poll)).dispatch;
  const active = await dispatch();
  assert.equal(active.nodes.find((n) => n.name === 'wsl').active, 1);
  assert.deepEqual(active.handoffs, []);
  await wait(Math.max(0, 45050 - (performance.now() - issued)));
  const overdue = await dispatch();
  assert.equal(overdue.nodes.find((n) => n.name === 'wsl').overdue, 1);
  assert.deepEqual(overdue.handoffs, []);
  const replacement = await claim(1);
  assert.equal(replacement.job, lost.job);
  assert.equal(replacement.index, lost.index);
  assert.deepEqual(replacement.test, lost.test);
  const transfer = await dispatch();
  assert.equal(transfer.nodes.find((n) => n.name === 'linux').active, 1);
  assert.deepEqual(transfer.handoffs, [{ from: nodes[2].id, to: nodes[1].id, reason: 'expired', count: 1 }]);
  await post(nodes[2], 'heartbeat', ticket(lost), 409);
  const report = await evaluate(1, replacement, 'takeover');
  await result(1, replacement, report);
  await result(2, lost, late, 409);
  const elapsed = Math.round(performance.now() - issued);
  t.diagnostic(JSON.stringify(Object.fromEntries(peers.map((p, i) => [p.name, timings[i]]))));
  const final = await dispatch();
  assert.deepEqual(final.handoffs, transfer.handoffs);
  assert.equal(
    final.nodes.reduce((n, row) => n + row.completed, 0),
    cases.length,
  );
  assert.ok(final.nodes.every((n) => !n.active && !n.overdue && n.passed === n.completed));
  const owner = users.find((u) => u.id === jobs.find((j) => j.id === lost.job).owner);
  const summary = await post(owner, 'job', poll);
  assert.equal(summary.execution.nodes, final.nodes.filter((n) => n.completed).length);
  assert.ok(!('dispatch' in summary || 'handoffs' in summary));
  assert.ok(nodes.every((n) => !JSON.stringify(summary).includes(n.id)));
  const ordered = jobs.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)).map((j) => j.id);
  const { rows, ranks } = await board();
  assert.deepEqual(
    rows.map((r) => r.id),
    ordered,
  );
  assert.deepEqual(ranks.score, ordered);
  assert.ok(rows.every((r) => r.scores.score === 1));
  const ws = await api('workspace', { project, includeRunners: true });
  assert.equal(ws.jobs.length, count);
  assert.ok(ws.jobs.every((job) => job.state === 'done' && job.completed === 3));
  assert.ok(ws.jobs.every((job) => !('handoffs' in job || 'dispatch' in job)));
  const totals = nodes.map((node) => ws.runners.find((r) => r.id === node.id).recent);
  assert.deepEqual(
    totals.map((stats) => stats.passed),
    [12, 13, 11],
  );
  assert.deepEqual(
    totals.map((stats) => stats.retries),
    [0, 1, 0],
  );
  const { events } = await api('audit', { project, limit: 100 });
  assert.equal(events.filter((e) => e.operation === 'submit').length, count);
  assert.equal(events.filter((e) => e.operation === 'result').length, count * cases.length);
  t.diagnostic(
    `36/36; Desktop 12, PC2 13, WSL 11. PC2 recovery ${elapsed} ms; stale writes rejected; ranks and audit match`,
  );
});
