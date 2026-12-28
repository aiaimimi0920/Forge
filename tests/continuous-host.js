// Synthetic local queue. Three real, independently polling candidate processes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { continuousPool } from './continuous-pool.js';
import { pressureWave, finishingPeer, burstTail } from './pressure-wave.js';

const args = process.argv.slice(2);
const compareTurn = args.at(-1) === '--compare-turn';
const staggered = compareTurn || args.at(-1) === '--staggered';
if (staggered) args.pop();
const replayTail = args.at(-1) === '--replay-tail';
if (replayTail) args.pop();
const compare = args.at(-1) === '--compare';
if (compare) args.pop();
const recorded = { desktop: [296, 296], wsl: [358, 354], linux: [2561, 2255] };

function distribution(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    mean: Math.round(sorted.reduce((a, b) => a + b) / sorted.length),
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

const pool = (t, reuse, sizes) => continuousPool(t, args, reuse, sizes);

async function burst(t, reuse, pairedSamples = true) {
  const { nodes, jobs, submit, poll } = await pool(t, reuse);
  if (staggered) {
    for (const n of nodes) {
      assert.equal(await n.claim(recorded[n.name].join(':')), null);
    }
  }
  await Promise.all(Array.from({ length: 6 }, (_, i) => submit(0, 1, i)));
  await Promise.all(Array.from({ length: 6 }, (_, i) => submit(i + 1, 3, 0)));
  const start = performance.now();
  const shorts = [];
  const seen = new Set(),
    served = [],
    service = [];
  async function consume(node) {
    const startups = [];
    if (staggered && node.name !== 'linux') await wait(100);
    const timeline = [];
    const checks = { built: 0, local: 0, shared: 0 };
    let points = 0,
      busyMs = 0;
    for (;;) {
      // Every trace in this successful batch is ready and the process is
      // bounded to 120 s. Keep the historical syntax comparison hint-free.
      const initial = staggered && node.name === 'linux' && !points;
      // With twelve queued jobs, the first poll cannot trigger a tail grace.
      // Only the evidence for the in-flight lease differs in the turn control.
      const hint = initial ? recorded.linux.slice(pairedSamples ? 0 : 1) : startups.slice(-3);
      const task = await node.claim(compare ? undefined : hint.join(':'));
      if (!task) break;
      const began = performance.now();
      const j = jobs.get(task.job);
      assert.equal(task.leaseSeconds, 45);
      assert.equal(task.source.files['main.py'], j.code);
      const key = `${task.job}:${task.index}`;
      assert.ok(!seen.has(key));
      seen.add(key);
      served.push(j.user);
      j.wait ??= Date.now() - j.created;
      if (j.count === 1) shorts.push(j);
      const check = await node.judge(task, { startups });
      j.done = Date.now() - j.created;
      checks[check]++;
      points++;
      const ms = Math.round(performance.now() - began);
      service.push(ms);
      timeline.push([j.user, task.index, Math.round(began - start), ms, check]);
      busyMs += ms;
    }
    return { name: node.name, points, checks, busyMs, startupMs: distribution(startups), timeline };
  }
  const results = await Promise.allSettled(nodes.map(consume));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const stats = results.map((r) => r.value);
  const elapsed = Math.round(performance.now() - start);
  const count = (kind) => stats.reduce((n, s) => n + s.checks[kind], 0);
  assert.equal(seen.size, 24);
  assert.ok(stats.every((n) => n.points > 0));
  for (const [id, job] of jobs) {
    const result = await poll(id);
    assert.equal(result.state, 'done');
    assert.equal(result.completed, job.count);
    assert.ok(Number.isSafeInteger(result.queueMs) && result.queueMs >= 0 && result.queueMs <= job.wait);
    assert.deepEqual(result.dispatch.handoffs, []);
  }
  const waits = (count) => [...jobs.values()].filter((j) => j.count === count).map((j) => j.wait);
  const single = shorts.map((j) => j.wait);
  assert.equal(single.length, 6);
  t.diagnostic(
    JSON.stringify({
      elapsed,
      perMinute: Math.round(((60000 * seen.size) / elapsed) * 10) / 10,
      reuse,
      startupHints: !compare,
      builds: count('built'),
      local: count('local'),
      shared: count('shared'),
      served,
      shortWaitMs: distribution(single),
      shortFirstMs: single[0],
      shortFollowUpMs: distribution(single.slice(1)),
      shortSeriesMs: single,
      secondTurn: served.indexOf(0, served.indexOf(0) + 1) + 1,
      shortFollowUpDoneMs: distribution(shorts.slice(1).map((j) => j.done)),
      multiDoneMs: distribution([...jobs.values()].filter((j) => j.count === 3).map((j) => j.done)),
      longWaitMs: distribution(waits(3)),
      staggered,
      pointMs: distribution(service),
      stats,
    }),
  );
  assert.equal(new Set(served.slice(0, 7)).size, 7, 'repeat turn before all seven entrants were served');
  assert.ok(count('built') >= jobs.size);
  if (!reuse) assert.equal(count('shared'), 0);
  return count('shared');
}

test('burst of single-point jobs mixed with longer multi-point submissions', async (t) => {
  if (staggered) assert.ok(!compare && !replayTail);
  if (compareTurn) {
    for (const paired of [false, true, true, false])
      await t.test(paired ? 'two samples' : 'one sample', async (t) => burst(t, true, paired));
    return;
  }
  if (!compare) return burst(t, true);
  let reused = 0;
  for (const reuse of [false, true, true, false]) {
    await t.test(reuse ? 'same-environment' : 'baseline', async (t) => {
      reused += await burst(t, reuse);
    });
  }
  assert.ok(reused > 0, 'no cross-process syntax reuse observed');
});

async function lastShort(t, count, pair) {
  const { nodes, submit, poll } = await pool(t, true, count === 2 && !pair ? [1, 2] : [1]);
  async function enqueue(variant) {
    if (pair === 'burst') return burstTail(submit, finished, fast[0], variant);
    const ids = [await submit(4, pair ? 1 : count, variant)];
    if (pair) ids.push(await submit(5, 1, variant));
    return ids;
  }
  async function finished(ids) {
    for (const id of ids) {
      const result = await poll(id);
      assert.equal(result.state, 'done');
      assert.equal(result.completed, pair ? 1 : count);
      assert.deepEqual(result.dispatch.handoffs, []);
    }
  }
  // Optional control: replay the three idle-host pairs from ACCEPTANCE.md
  // (2026-12-27), never recorded tasks, timings of answers or verdicts.
  const replay = replayTail && count === 2;
  const begin = performance.now();
  if (!replay) for (let i = 0; i < nodes.length; i++) await submit(i, 1, 'prime');
  const measured = await Promise.all(
    nodes.map(async (node) => {
      const startups = replay ? recorded[node.name] : [];
      if (!replay) assert.equal(await node.judge(await node.claim(), { startups }), 'built');
      assert.equal(startups.length, 2);
      return { node, startup: startups.join(':'), ms: distribution(startups).mean };
    }),
  );
  measured.sort((a, b) => a.ms - b.ms);
  t.diagnostic(
    JSON.stringify({ replay, samples: measured.map(({ node, startup }) => [node.name, startup]) }),
  );
  const fast = measured.slice(0, count);
  const slow = measured.at(-1);
  const samples = slow.startup.split(':').map(Number);
  const qualifies = (p) => p.ms > 0 && p.ms <= 650 && p.ms * 3 <= slow.ms;
  if (!qualifies(fast[0]) || Math.min(...samples) < 1500 || Math.min(...samples) >= 4000)
    return t.skip('measured engines do not exhibit the required moderate startup disparity');
  async function refresh() {
    assert.ok(performance.now() - begin < 120000);
    // An identical idle poll may leave seen unchanged for up to 15 seconds.
    for (const peer of fast) {
      assert.equal(await peer.node.claim(), null);
      assert.equal(await peer.node.claim(peer.startup), null);
    }
  }
  if (pair) {
    await refresh();
    // If both qualify, withdraw one hint to exercise the single-slot path.
    if (qualifies(fast[1])) assert.equal(await fast[1].node.claim(), null);
    const ids = await enqueue('one-slot');
    const start = performance.now();
    const first = await slow.node.claim(slow.startup);
    const claimMs = Math.round(performance.now() - start);
    const second = await fast[0].node.claim(fast[0].startup);
    assert.deepEqual([first.job, second.job], ids);
    const checks = await Promise.all([slow.node.judge(first), fast[0].node.judge(second)]);
    assert.deepEqual(checks, ['built', 'built']);
    await finished(ids);
    t.diagnostic(JSON.stringify({ oneSlot: fast[0].node.name, first: slow.node.name, claimMs }));
  }
  if (!fast.every(qualifies)) return t.skip('two fast peers required for ABBA and partial fallback');
  for (const [i, enabled] of [false, true, true, false].entries()) {
    await refresh();
    // One fast node can run in both arms of a pair. Keep every build cold.
    const ids = await enqueue(count === 2 ? i : Math.floor(i / 2));
    const claimed = new Set();
    const start = performance.now();
    const results = await Promise.all(
      [slow, ...fast].map(async (peer, pos) => {
        if (pos) await wait(100);
        const task = await peer.node.claim(pos || enabled ? peer.startup : undefined);
        if (!task) return null;
        assert.ok(ids.includes(task.job));
        claimed.add(`${task.job}:${task.index}`);
        const claimMs = Math.round(performance.now() - start);
        assert.equal(await peer.node.judge(task), 'built');
        return { name: peer.node.name, claimMs, elapsed: Math.round(performance.now() - start) };
      }),
    );
    t.diagnostic(JSON.stringify({ enabled, results }));
    assert.equal(Boolean(results[0]), !enabled);
    assert.equal(results.filter(Boolean).length, count);
    assert.equal(claimed.size, count);
    await finished(ids);
  }
  await refresh();
  const ids = await enqueue('fallback');
  const start = performance.now();
  const pending = slow.node.claim(slow.startup);
  let first;
  if (count === 2) {
    await wait(100);
    first = await fast[0].node.claim(fast[0].startup);
    assert.ok(ids.includes(first.job));
  }
  const task = await pending;
  const claimMs = Math.round(performance.now() - start);
  assert.ok(ids.includes(task.job));
  assert.ok(claimMs >= 345);
  if (first) {
    if (pair) assert.notEqual(first.job, task.job);
    else assert.notEqual(first.index, task.index);
    assert.equal(await fast[0].node.judge(first), 'built');
  }
  assert.equal(await slow.node.judge(task), 'built');
  await finished(ids);
  t.diagnostic(JSON.stringify({ fallback: slow.node.name, claimMs }));
}

test('last short job: staggered polls with measured startup disparity', (t) => lastShort(t, 1));
test('last two short points: enough fast peers and partial fallback', (t) => lastShort(t, 2));
test('two entrants with one cold short job each: fast pair and partial fallback', (t) =>
  lastShort(t, 2, 'entrants'));
test('last two siblings of a burst: fast pair and partial fallback', (t) => lastShort(t, 2, 'burst'));

test('aged pressured tail: fast poll just after the spare window', { skip: !replayTail }, async (t) => {
  const {
    nodes: [, linux, laptop],
    submit,
    poll,
  } = await pool(t, true, [1]);
  const quick = recorded.wsl.join(':');
  for (const [i, enabled] of [false, true, true, false].entries()) {
    // Age the queue on the real worker clock. Serving the older entry puts a
    // recent, available fast peer on record without editing the roster or DB.
    const older = await submit(3, 1, `older-${i}`);
    const id = await submit(4, 1, `aged-${i}`);
    const queued = performance.now();
    await wait(6000);
    const first = await laptop.claim(quick);
    assert.equal(first.job, older);
    assert.equal(await laptop.judge(first), 'built');
    assert.equal((await poll(older)).state, 'done');
    await wait(Math.max(0, 12050 - (performance.now() - queued)));
    const start = performance.now();
    const results = await Promise.all(
      [linux, laptop].map(async (node) => {
        if (node === laptop) await wait(100);
        const task = await (node === laptop
          ? node.claim(quick)
          : node.claim(enabled ? recorded.linux.join(':') : undefined, 'io'));
        if (!task) return null;
        assert.equal(task.job, id);
        assert.equal(await node.judge(task), 'built');
        const result = await poll(id);
        const elapsed = Math.round(performance.now() - start);
        t.diagnostic(JSON.stringify({ enabled, name: node.name, queueMs: result.queueMs, elapsed }));
        assert.ok(result.queueMs >= 12000 && result.queueMs < 30000);
        assert.equal(result.state, 'done');
        assert.equal(result.completed, 1);
        assert.deepEqual(result.dispatch.handoffs, []);
        return node.name;
      }),
    );
    assert.deepEqual(results.filter(Boolean), [enabled ? laptop.name : linux.name]);
  }
});

test('finishing peer: last cold submission in a burst', { skip: !replayTail }, (t) =>
  finishingPeer(t, pool, recorded),
);

test('finishing double: avoid a second cold build without pressure', { skip: !replayTail }, (t) =>
  finishingPeer(t, pool, recorded, 2),
);
test('finishing triple: last point without pressure', (t) =>
  finishingPeer(t, pool, replayTail ? recorded : null, 3));

for (const name of ['desktop', 'wsl']) {
  test(`pressured double build: ${name}`, { skip: !replayTail }, (t) =>
    pressureWave(t, pool, name, recorded),
  );
}

test('syntax reuse still runs and scores the next case on a different engine', async (t) => {
  const {
    nodes: [desktop, , laptop],
    submit,
    poll,
  } = await pool(t);
  const broken = await submit(1, 1, 0, 'print(');
  const invalid = await desktop.claim();
  assert.equal(invalid.job, broken);
  await desktop.judge(invalid, { expected: 'compile' });
  assert.equal((await poll(broken)).failure, 'compile');

  const id = await submit(2, 3, 0, 'print(9)');
  const first = await desktop.claim();
  assert.equal(first.job, id);
  assert.equal(await desktop.judge(first), 'built');
  const second = await laptop.claim();
  assert.equal(second.job, id);
  assert.equal(second.index, 1);
  assert.equal(await laptop.judge(second, { expected: 'wrong' }), 'shared');
  const result = await poll(id);
  assert.equal(result.state, 'failed');
  assert.deepEqual(
    result.details.map((d) => d.status),
    ['ok', 'wrong'],
  );
  assert.equal(await desktop.claim(), null);
});

test('candidate exits before result delivery, another node takes over and the original rejoins', async (t) => {
  const {
    nodes: [desktop, linux, laptop],
    submit,
    poll,
  } = await pool(t);
  const id = await submit(1, 1, 0);
  const task = await laptop.claim();
  assert.equal(task.job, id);
  assert.equal(task.leaseSeconds, 45);
  const ticket = { job: id, index: task.index, token: task.token };
  const start = performance.now();
  let renewed = start;
  const [late] = await laptop.peer.run(task, async () => {
    await laptop.send('heartbeat', ticket);
    renewed = performance.now();
  });
  assert.equal(late.status, 'ok');
  await laptop.peer.close();
  assert.equal(await desktop.claim(), null);
  const other = await submit(2, 1, 0);
  const concurrent = await linux.claim();
  assert.equal(concurrent.job, other);
  await linux.judge(concurrent);
  assert.equal((await poll(other)).state, 'done');
  assert.equal((await poll(id)).completed, 0);
  await wait(Math.max(0, task.leaseSeconds * 1000 + 100 - (performance.now() - renewed)));
  const takeover = await desktop.claim();
  assert.equal(takeover.job, id);
  assert.equal(takeover.index, task.index);
  assert.deepEqual(takeover.test, task.test);
  await laptop.send('heartbeat', ticket, 409);
  await desktop.judge(takeover);
  const recoveredMs = Math.round(performance.now() - start);
  await laptop.send('result', { ...ticket, report: late }, 409);
  const recovered = await poll(id);
  assert.equal(recovered.state, 'done');
  assert.equal(recovered.completed, 1);
  assert.deepEqual(recovered.dispatch.handoffs, [
    { from: laptop.id, to: desktop.id, reason: 'expired', count: 1 },
  ]);
  await laptop.peer.restart();
  const next = await submit(3, 1, 0);
  const resumed = await laptop.claim();
  assert.equal(resumed.job, next);
  assert.equal(await laptop.judge(resumed), 'built');
  assert.equal((await poll(next)).state, 'done');
  t.diagnostic(`PC2 continued, desktop recovered in ${recoveredMs} ms, stale writes rejected, WSL rejoined`);
});
