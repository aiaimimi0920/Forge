// Cold Python claims on pinned engines. Never change the installed services.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { candidates } from './candidate-engines.js';

const args = process.argv.slice(2);
const events = args.at(-1) === '--events';
const leaseTrial = args.at(-1) === '--lease-loss';
const compare = args.at(-1) === '--compare-overlap';
if (events || leaseTrial || compare) args.pop();
const peers = await candidates(args, { cacheTrial: !leaseTrial, leaseTrial });
const tasks = ['print(int(input())**2)', 'print(0)', 'print('].map((code, i) => {
  const source = { language: 'python', files: { 'main.py': code } };
  return {
    job: `startup-${i}`,
    index: 0,
    stage: 'official',
    leaseSeconds: 45,
    token: 'fixture',
    problem: { profile: 'standard', type: 'standard', timeMs: 3000, memoryMB: 128 },
    source,
    sourceHash: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
    test: { input: '5', expected: '25' },
  };
});

// Docker events and the runner's monotonic trace need not share a clock.
// Keep cross-clock offsets signed: start can be logged after the ready line.
function lifecycle(trace, frames) {
  assert.equal(frames.length, trace.length);
  return frames.map((row, i) => {
    assert.deepEqual(
      row.map(([action]) => action),
      ['create', 'start', 'die', 'destroy'],
    );
    const times = row.map(([, ms]) => ms);
    assert.ok(times.every((ms, j) => Number.isSafeInteger(ms) && (!j || ms >= times[j - 1])));
    const [create, start, die, destroy] = times;
    const { startupMs, requestMs, cleanupMs } = trace[i];
    const close = startupMs + requestMs;
    return {
      createMs: create,
      createToStartMs: start - create,
      readyMinusStartMs: trace[i].ready ? startupMs - start : null,
      dieMinusCloseMs: die - close,
      dieToDestroyMs: destroy - die,
      exitMinusDestroyMs: close + cleanupMs - destroy,
    };
  });
}

async function measure(peer, variant) {
  const { report } = await peer.batch(tasks, variant ?? (events ? 'events' : false));
  const { elapsed, trace, status, heartbeats } = report;
  const sum = (key) => trace.reduce((total, row) => total + row[key], 0);
  // A failed launch can have incomplete daemon history. Keep the runner trace
  // visible even when lifecycle() correctly rejects those missing events.
  if ((events || compare) && trace.some((row) => !row.ready)) {
    console.error(JSON.stringify({ name: peer.name, status, trace, frames: report.events }));
  }
  console.log(
    JSON.stringify({
      name: peer.name,
      variant,
      disk: report.disk,
      phases: report.phases,
      elapsed,
      heartbeats,
      startupMs: sum('startupMs'),
      requestMs: sum('requestMs'),
      cleanupMs: sum('cleanupMs'),
      trace,
      events: events || compare ? lifecycle(trace, report.events) : undefined,
      status,
    }),
  );
  assert.deepEqual(status, ['ok', 'wrong', 'compile']);
  assert.deepEqual(
    trace.map((row) => row.mode),
    ['build', 'run', 'build', 'run', 'build'],
  );
  assert.ok(trace.every((row) => row.ready));
  if (compare) {
    assert.deepEqual(
      report.phases.map((p) => p.mode),
      trace.map((p) => p.mode),
    );
    for (const [i, row] of report.phases.entries()) {
      assert.ok(
        row.launch <= row.ready &&
          row.ready <= row.sent &&
          row.sent <= row.closing &&
          row.closing <= row.closed,
      );
      if (!i) continue;
      const previous = report.phases[i - 1];
      assert.ok(row.sent >= previous.closed, 'payload before previous cleanup');
      if (variant === 'serial' || row.mode === 'build') assert.ok(row.launch >= previous.closed);
      else assert.ok(row.launch < previous.closed, 'no actual overlap with build cleanup');
    }
  }
  return elapsed;
}

async function loseLease(peer) {
  for (const grace of ['legacy', 'current', 'current', 'legacy', 'early']) {
    const { report: trace, startup } = await peer.loseLease(tasks[0], grace);
    console.log(JSON.stringify({ name: peer.name, grace, trace }));
    assert.equal(startup, '');
    assert.equal(trace.length, 1);
    const [row] = trace;
    assert.deepEqual([row.mode, row.ready, row.startupExpired, row.requestMs], ['build', false, false, 0]);
    assert.ok([1, 2].includes(row.killAttempts));
    for (const ms of [row.killMs, row.reapMs]) assert.ok(Number.isSafeInteger(ms) && ms >= 0);
    assert.ok(row.killMs + row.reapMs <= row.cleanupMs + 1);
  }
}

async function run(peer) {
  if (leaseTrial) return loseLease(peer);
  if (!compare) return measure(peer);
  const elapsed = [];
  for (const variant of ['serial', 'overlap', 'overlap', 'serial'])
    elapsed.push(await measure(peer, variant));
  console.log(JSON.stringify({ name: peer.name, abbaMs: elapsed }));
}

const results = await Promise.allSettled(peers.map(run));
for (const result of results) if (result.status === 'rejected') throw result.reason;
