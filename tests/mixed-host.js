// Candidate pool only: synthetic submissions and local workerd/D1/R2, never production leases.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { candidates } from './candidate-engines.js';
import { localWorker } from './local-worker.js';

const ticket = ({ job, index, token }) => ({ job, index, token });

async function setup(t) {
  const peers = await candidates(process.argv.slice(2));
  for (const { name, sample } of peers) {
    assert.equal(sample.available, true, `${name}: native pressure counters unavailable`);
    assert.ok([null, 'cpu', 'memory', 'io'].includes(sample.reason));
    t.diagnostic(`${name}: native counters verified; pressure=${sample.reason ?? 'none'}`);
  }
  const { admin, post, session, dispose } = await localWorker('mixed', true);
  t.after(dispose);
  const api = (op, data) => post(admin, op, data);
  const { id: project } = await api('project', { name: 'Candidate pool', language: 'python' });
  const user = await session(project, 'member', 0);
  const nodes = [];
  for (const { name } of peers) {
    const { id, token } = await api('access', { project, role: 'runner', trusted: true, name });
    nodes.push({ id, headers: { Authorization: 'Bearer ' + token, 'X-Forge-Lease': 'short' } });
  }
  const arenas = [];
  for (const size of [1, 2, 3]) {
    const problem = {
      type: 'standard',
      title: `Square ${size}`,
      code: `Square${size}`,
      statement: 'Print the square.',
      policy: 'local',
      timeMs: 1000,
      cases: [3, 5, 7].slice(0, size).map((n) => ({ tier: 'official', input: `${n}`, expected: `${n * n}` })),
    };
    const draft = await api('draft', { project, problem });
    const { id: version } = await api('publish', { id: draft.id, rev: draft.rev });
    arenas[size] = (await api('arena', { version, title: problem.title, limit: 10 })).id;
  }
  const submit = (size) =>
    post(user, 'submit', {
      arena: arenas[size],
      language: 'python',
      files: { 'main.py': 'print(int(input())**2)' },
    });
  const poll = (id) => api('job', { id, poll: true });
  const claim = (i) => post(nodes[i], 'claim', { environment: peers[i].name, profiles: ['standard'] });
  const finish = (i, task, report, status) => post(nodes[i], 'result', { ...ticket(task), report }, status);
  const idle = async () => {
    const replies = await Promise.all(peers.map((_, i) => claim(i)));
    assert.ok(replies.every((reply) => reply === null));
  };
  return { peers, nodes, submit, poll, claim, finish, idle };
}

test('Windows CPU follow-up: spare capacity, saturation and recovery', async (t) => {
  // Only the clock and Windows counters are synthetic. Replay the actual
  // claim header sequence, not a forced load on the user's desktop.
  const script =
    'import json; from tests.test_pressure import windows_claim_hints; print(json.dumps(windows_claim_hints()))';
  const hints = JSON.parse(
    execFileSync('python', ['-B', '-c', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    }),
  );
  assert.deepEqual(hints, [null, 'cpu', 'cpu', 'cpu', null]);
  const { peers, nodes, submit, poll, claim, finish, idle } = await setup(t);
  const desktop = (sample) => {
    const headers = nodes[0].headers;
    if (hints[sample]) headers['X-Forge-Pressure'] = hints[sample];
    else delete headers['X-Forge-Pressure'];
    return claim(0);
  };
  async function judge(i, task, job, index) {
    assert.deepEqual([task.job, task.index, task.leaseSeconds], [job.id, index, 45]);
    const { report } = await peers[i].judge(task);
    assert.equal(report.status, 'ok');
    await finish(i, task, report);
  }
  await idle();
  const pair = await submit(2);
  assert.equal(await desktop(1), null);
  // At +500 ms the old sampler cleared the header and took this point.
  assert.equal(await desktop(2), null);
  const pc2 = await claim(1);
  const wsl = await claim(2);
  const extra = await submit(1);
  const saturated = await desktop(3);
  await Promise.all([judge(1, pc2, pair, 0), judge(2, wsl, pair, 1), judge(0, saturated, extra, 0)]);

  // Both alternatives are idle again. A stale CPU hint would still yield.
  await Promise.all([1, 2].map(async (i) => assert.equal(await claim(i), null)));
  const recovered = await submit(1);
  await judge(0, await desktop(4), recovered, 0);
  for (const job of [pair, extra, recovered]) {
    const result = await poll(job.id);
    assert.equal(result.state, 'done');
    assert.equal(result.completed, job === pair ? 2 : 1);
    assert.deepEqual(result.dispatch.handoffs, []);
  }
  t.diagnostic(
    JSON.stringify({
      hints,
      pair: [peers[1].name, peers[2].name],
      saturated: peers[0].name,
      recovered: peers[0].name,
    }),
  );
});

test('PC2 startup stall: measure cleanup and hand off the same point', async (t) => {
  const { peers, nodes, submit, poll, claim, finish, idle } = await setup(t);
  for (const [option, target] of [
    [4, 0],
    [3, 0],
    [3, 2],
    [4, 2],
  ]) {
    await idle();
    const { id } = await submit(1);
    const original = await claim(1);
    assert.equal(original.job, id);
    const start = performance.now();
    const { report, trace, startup } = await peers[1].judge(original, option);
    assert.equal(report.status, 'infra');
    assert.equal(report.diagnostic, 'sandbox startup deadline exceeded');
    assert.equal(startup, '8000');
    assert.equal(trace.length, 1);
    const [row] = trace;
    assert.deepEqual([row.mode, row.ready, row.requestMs], ['build', false, 0]);
    assert.deepEqual(await finish(1, original, report), { retry: true });
    const retry = await claim(target);
    const retryMs = Math.round(performance.now() - start);
    assert.deepEqual([retry.job, retry.index], [id, original.index]);
    assert.deepEqual(retry.test, original.test);
    const next = await peers[target].judge(retry);
    assert.equal(next.report.status, 'ok');
    await finish(target, retry, next.report);
    const totalMs = Math.round(performance.now() - start);
    await finish(1, original, report, 409);
    const done = await poll(id);
    assert.deepEqual([done.state, done.completed], ['done', 1]);
    assert.equal(done.dispatch.nodes.find((n) => n.id === nodes[1].id).startupTimeouts, 1);
    assert.deepEqual(done.dispatch.handoffs, [
      { from: nodes[1].id, to: nodes[target].id, reason: 'infra', count: 1 },
    ]);
    t.diagnostic(JSON.stringify({ legacy: option === 4, target: peers[target].name, row, retryMs, totalMs }));
  }
});

test('PC2 startup timeout while both peers are finishing short submissions', async (t) => {
  const { peers, nodes, submit, poll, claim, finish, idle } = await setup(t);
  await idle();
  const fast = [0, 2];
  const pair = async () => {
    const ids = await Promise.all(fast.map(() => submit(1)));
    const tasks = await Promise.all(fast.map(claim));
    assert.deepEqual(new Set(tasks.map((task) => task.job)), new Set(ids.map((j) => j.id)));
    return tasks;
  };
  const complete = async (i, task) => {
    const { report, startup } = await peers[i].judge(task);
    assert.equal(report.status, 'ok');
    assert.equal((await finish(i, task, report)).state, 'done');
    return startup;
  };
  const warm = await pair();
  const hints = await Promise.all(fast.map((i, k) => complete(i, warm[k])));
  t.diagnostic(`desktop / WSL measured startup: ${hints.join(' / ')}`);
  const spare = fast.find((i, k) => {
    const samples = hints[k].split(':').map(Number);
    const average = Math.round((samples[0] + samples[1]) / 2);
    return samples.length === 2 && average > 0 && average <= 650;
  });
  if (spare === undefined) return t.skip('neither peer has two sufficiently fast starts');
  for (const [k, i] of fast.entries()) nodes[i].headers['X-Forge-Startup'] = hints[k];
  const { id } = await submit(1);
  const first = await claim(1);
  assert.equal(first.job, id);
  const fault = await peers[1].judge(first, 3);
  assert.equal(fault.report.diagnostic, 'sandbox startup deadline exceeded');
  assert.equal(fault.startup, '8000');
  nodes[1].headers['X-Forge-Startup'] = fault.startup;
  // Hold only the reports so both leases remain busy until the first re-poll.
  const busy = await pair();
  const next = await Promise.all(fast.map((i, k) => peers[i].judge(busy[k])));
  assert.deepEqual(await finish(1, first, fault.report), { retry: true });
  const start = performance.now();
  const immediate = await claim(1);
  for (const [k, i] of fast.entries()) {
    assert.equal(next[k].report.status, 'ok');
    assert.equal((await finish(i, busy[k], next[k].report)).state, 'done');
    nodes[i].headers['X-Forge-Startup'] = next[k].startup;
  }
  const target = immediate ? 1 : spare;
  const retry = immediate ?? (await claim(target));
  assert.deepEqual([retry.job, retry.index, retry.test], [id, first.index, first.test]);
  await complete(target, retry);
  await finish(1, first, fault.report, 409);
  const done = await poll(id);
  assert.deepEqual([done.state, done.completed], ['done', 1]);
  assert.equal(done.dispatch.nodes.find((n) => n.id === nodes[1].id).startupTimeouts, 1);
  assert.deepEqual(done.dispatch.handoffs, [
    { from: nodes[1].id, to: nodes[target].id, reason: 'infra', count: 1 },
  ]);
  t.diagnostic(`PC2 → ${peers[target].name}: ${Math.round(performance.now() - start)} ms after infra`);
  assert.equal(target, spare, 'PC2 immediately reclaimed its own startup failure');
});

for (const busy of [false, true]) {
  test(`two startup faults: ${busy ? 'finishing' : 'idle'} third runner gets the last attempt`, async (t) => {
    await lastAttempt(t, busy);
  });
}

async function lastAttempt(t, busy) {
  const { peers, nodes, submit, poll, claim, finish, idle } = await setup(t);
  if (busy) nodes[2].headers['X-Forge-Startup'] = '358:354';
  await idle();
  const { id } = await submit(1);
  const failures = [];
  let other;
  for (const i of [1, 0]) {
    const task = await claim(i);
    assert.deepEqual([task.job, task.index], [id, 0]);
    const { report, trace } = await peers[i].judge(task, 3);
    assert.equal(report.status, 'infra');
    assert.equal(report.diagnostic, 'sandbox startup deadline exceeded');
    assert.deepEqual(
      trace.map((s) => [s.mode, s.ready, s.requestMs]),
      [['build', false, 0]],
    );
    assert.equal(await claim(2), null); // The spare is polling but cannot take a live lease.
    if (busy && i === 0) {
      const extra = await submit(1);
      const current = await claim(2);
      assert.equal(current.job, extra.id);
      const result = await peers[2].judge(current);
      assert.equal(result.report.status, 'ok');
      other = { current, report: result.report }; // Hold the receipt, not execution.
    }
    assert.deepEqual(await finish(i, task, report), { retry: true });
    failures.push({ i, task, report });
  }
  const start = performance.now();
  for (const i of [1, 0]) assert.equal((await claim(i))?.job, undefined, `${peers[i].name} took attempt 3`);
  if (other) {
    assert.equal((await finish(2, other.current, other.report)).state, 'done');
    assert.equal((await poll(other.current.job)).completed, 1);
  }
  const last = await claim(2);
  assert.deepEqual([last.job, last.index, last.test], [id, 0, failures[0].task.test]);
  const { report } = await peers[2].judge(last);
  assert.equal(report.status, 'ok');
  assert.equal((await finish(2, last, report)).state, 'done');
  const ms = Math.round(performance.now() - start);
  for (const f of failures) await finish(f.i, f.task, f.report, 409);
  const done = await poll(id);
  assert.deepEqual([done.state, done.completed], ['done', 1]);
  for (const i of [1, 0])
    assert.equal(done.dispatch.nodes.find((n) => n.id === nodes[i].id).startupTimeouts, 1);
  assert.deepEqual(done.dispatch.handoffs, [
    { from: nodes[1].id, to: nodes[0].id, reason: 'infra', count: 1 },
    { from: nodes[0].id, to: nodes[2].id, reason: 'infra', count: 1 },
  ]);
  t.diagnostic(`PC2 → desktop → WSL: ${ms} ms from second failure receipt to done`);
}

test('three candidate engines: mixed queue, spare capacity and startup fault', async (t) => {
  const { peers, nodes, submit, poll, claim, finish, idle } = await setup(t);
  const measured = new Map();
  // Cold submissions: each point includes both a build and a run. Delay only
  // the desktop supervisor. Do not confuse the scripted polls with service latency.
  async function wave(label, sizes) {
    await idle();
    const jobs = await Promise.all(sizes.map(submit));
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const queues = [];
    const issue = async (i) => {
      const task = await claim(i);
      if (task) queues.push(Date.now() - jobs.find((j) => j.id === task.job).created);
      return task;
    };
    const tasks = [await issue(0), ...(await Promise.all([issue(1), issue(2)]))];
    const claimMs = elapsed();
    const points = sizes.reduce((a, b) => a + b, 0);
    const issued = tasks.filter(Boolean);
    assert.equal(issued.length, points);
    assert.equal(new Set(issued.map((x) => x.job + ':' + x.index)).size, points);
    const stats = await Promise.all(
      tasks.map(async (task, i) => {
        if (!task) return null;
        assert.equal(task.leaseSeconds, 45);
        assert.equal(task.problem.timeMs, 1000);
        assert.ok(jobs.some((j) => j.id === task.job));
        const { startup, report, pressure } = await peers[i].judge(task, i === 0 ? 1 : 0);
        const startupTimeout = report.diagnostic === 'sandbox startup deadline exceeded';
        assert.equal(
          report.status,
          'ok',
          `${label} ${peers[i].name}: ${report.status}, startup=${startup}, startupTimeout=${startupTimeout}`,
        );
        await finish(i, task, report);
        nodes[i].headers['X-Forge-Startup'] = startup;
        measured.set(i, pressure);
        return { node: peers[i].name, startup, pressure, guestMs: Math.ceil(report.ms), doneMs: elapsed() };
      }),
    );
    const wallMs = elapsed();
    for (const job of jobs) {
      const result = await poll(job.id);
      assert.equal(result.state, 'done');
      assert.deepEqual(result.dispatch.handoffs, []);
    }
    t.diagnostic(
      JSON.stringify({
        label,
        queueMaxMs: Math.max(...queues),
        pointsPerMinute: Math.round(((points * 60000) / wallMs) * 10) / 10,
        claimMs,
        wallMs,
        points,
        stats: stats.filter(Boolean),
      }),
    );
    return tasks.map(Boolean);
  }

  // Paired control: on a fresh pool no hint exists, so the first poll wins.
  const cold = await wave('two-point-cold', [2]);
  assert.ok(cold[0]);
  assert.deepEqual(await wave('two-point', [2]), [false, true, true]);
  assert.deepEqual(await wave('three-point', [3]), [true, true, true]);
  assert.deepEqual(await wave('backlog', [1, 1, 1]), [true, true, true]);
  assert.deepEqual(await wave('mixed', [1, 2]), [true, true, true]);

  // Replay the last wave's native readings immediately. Publish all three before
  // enqueueing; poll pressured nodes first so FIFO alone can't pass a mixed run.
  const order = [0, 1, 2].sort((a, b) => Number(!!measured.get(b)) - Number(!!measured.get(a)));
  for (const i of order) {
    delete nodes[i].headers['X-Forge-Startup'];
    const reason = measured.get(i);
    assert.ok([null, 'cpu', 'memory', 'io'].includes(reason));
    if (reason) nodes[i].headers['X-Forge-Pressure'] = reason;
  }
  await idle();
  const measuredJob = await submit(1);
  const selected = order.find((i) => !measured.get(i)) ?? order[0];
  for (const i of order) {
    const task = await claim(i);
    if (i !== selected) {
      assert.equal(task, null);
      continue;
    }
    assert.equal(task?.job, measuredJob.id);
    const { report } = await peers[i].judge(task);
    assert.equal(report.status, 'ok');
    await finish(i, task, report);
    break;
  }
  const measuredResult = await poll(measuredJob.id);
  assert.equal(measuredResult.state, 'done');
  assert.deepEqual(measuredResult.dispatch.handoffs, []);
  const readings = order.map((i) => `${peers[i].name}:${measured.get(i) ?? 'none'}`);
  t.diagnostic(`native pressure replay ${readings.join(', ')} → ${peers[selected].name}`);
  for (const node of nodes) delete node.headers['X-Forge-Pressure'];

  await idle();
  const job = await submit(1);
  const start = performance.now();
  const original = await claim(2);
  assert.equal(original.job, job.id);
  const { report } = await peers[2].judge(original, 2);
  assert.equal(report.status, 'infra');
  assert.equal(report.diagnostic, 'sandbox startup deadline exceeded');
  assert.deepEqual(await finish(2, original, report), { retry: true });
  const retryAt = performance.now();
  assert.ok((await claim(2)) === null);
  const retry = await claim(1);
  assert.equal(retry.job, original.job);
  assert.equal(retry.index, original.index);
  const next = await peers[1].judge(retry);
  assert.equal(next.report.status, 'ok');
  await finish(1, retry, next.report);
  const end = performance.now();
  await finish(2, original, report, 409);
  const done = await poll(job.id);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.dispatch.handoffs, [
    { from: nodes[2].id, to: nodes[1].id, reason: 'infra', count: 1 },
  ]);
  t.diagnostic(`WSL → PC2: ${Math.round(end - start)} ms total, ${Math.round(end - retryAt)} ms after infra`);

  // Compare identical single-point submissions. Inject only the pressure header, not host load.
  await idle();
  for (const pressed of [true, false]) {
    if (pressed) nodes[1].headers['X-Forge-Pressure'] = 'io';
    else delete nodes[1].headers['X-Forge-Pressure'];
    const one = await submit(1);
    const began = performance.now();
    const first = await claim(1);
    if (pressed) assert.equal(first, null);
    else assert.equal(first?.job, one.id);
    const i = pressed ? 2 : 1;
    const task = first ?? (await claim(i));
    assert.equal(task.job, one.id);
    const { report } = await peers[i].judge(task);
    assert.equal(report.status, 'ok');
    await finish(i, task, report);
    const done = await poll(one.id);
    assert.equal(done.state, 'done');
    assert.deepEqual(done.dispatch.handoffs, []);
    t.diagnostic(
      `PC2 pressure=${pressed ? 'io' : 'none'} → ${peers[i].name}: ${Math.round(performance.now() - began)} ms`,
    );
  }
});
