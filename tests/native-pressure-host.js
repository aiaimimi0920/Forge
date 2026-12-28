// Opt-in, passive observation. Never create load to force a particular outcome.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { continuousPool } from './continuous-pool.js';

async function claim(node) {
  const reading = await node.peer.exchange(null);
  assert.equal(reading.valid, true, `${node.name}: native counters unavailable`);
  assert.ok([null, 'cpu', 'memory', 'io'].includes(reading.reason));
  return { ...reading, task: await node.claim(undefined, reading.reason) };
}

test('live Windows CPU pressure on three candidate engines', async (t) => {
  const { nodes, submit, poll } = await continuousPool(t, process.argv.slice(2), true, [1, 2], {
    nativePressure: true,
  });
  const [desktop, ...others] = nodes;
  const idle = async (node) => {
    const { task, reason } = await claim(node);
    assert.equal(task, null);
    return reason;
  };
  await idle(desktop); // Establish a real GetSystemTimes baseline before queuing.
  let yielded = false,
    fallback = false,
    recovered = false;
  const windows = [];
  const counts = { cpu: 0, memory: 0, normal: 0, peerPressure: 0 };
  for (let i = 0; i < 24 && !(fallback && recovered); i++) {
    await wait(2100);
    // Sample on an empty queue until the desired transition actually occurs.
    // No extra containers are needed just to observe sustained load.
    const before = await claim(desktop);
    assert.equal(before.task, null);
    const { busy, windowMs, reason } = before;
    assert.ok(windowMs >= 2000 && windowMs <= 30000 && busy !== null, 'missing Windows CPU window');
    assert.ok(busy >= 0 && busy <= 100);
    windows.push(Math.round(busy * 100) / 100);
    assert.ok([null, 'cpu', 'memory'].includes(reason));
    counts[reason ?? 'normal']++;
    // Memory takes precedence even at 100% CPU. Do not deliberately start
    // more containers to test fallback while the desktop is short on RAM.
    if (reason === 'memory') continue;
    assert.equal(reason, busy >= 90 ? 'cpu' : null);
    if (reason === 'cpu' ? fallback : !yielded || recovered) continue;
    const spare = await Promise.all(others.map(idle));
    if (spare.some(Boolean)) {
      counts.peerPressure++;
      t.diagnostic(`Both peers must be free of pressure: ${JSON.stringify(spare)}`);
      continue;
    }
    const pair = await submit(0, 2, i);
    const first = await claim(desktop);
    assert.equal(first.windowMs, 0, 'missed the observation window');
    assert.equal(first.reason, reason);
    const { task } = first;
    assert.equal(task === null, !!reason);
    const leases = [];
    let early, extra, saturated;
    if (task) {
      leases.push([desktop, task]);
      recovered = true;
    } else {
      await wait(500);
      early = await claim(desktop);
      assert.equal(early.windowMs, 0, 'follow-up missed the original sampling window');
      assert.equal(early.reason, 'cpu');
      assert.equal(early.task, null);
      yielded = true;
    }
    // A newly pressured peer may defer a single remaining point. Ask the
    // other peer too; verify actual job/index identities below.
    for (const node of others) {
      if (leases.length === 2) break;
      const next = await claim(node);
      if (next.task) leases.push([node, next.task]);
    }
    assert.deepEqual(
      leases.map(([, lease]) => [lease.job, lease.index]),
      [
        [pair, 0],
        [pair, 1],
      ],
    );
    if (early && !fallback && (await idle(desktop)) === 'cpu') {
      // Both remote leases are active. A CPU hint must not strand the third point.
      extra = await submit(1, 1, i);
      saturated = await claim(desktop);
      assert.equal(saturated.task?.job, extra);
      leases.push([desktop, saturated.task]);
      fallback = saturated.reason === 'cpu';
    }
    const start = performance.now();
    await Promise.all(leases.map(([node, lease]) => node.judge(lease)));
    for (const id of extra ? [pair, extra] : [pair]) {
      const result = await poll(id);
      assert.equal(result.state, 'done');
      assert.equal(result.completed, id === pair ? 2 : 1);
      assert.deepEqual(result.dispatch.handoffs, []);
    }
    t.diagnostic(
      JSON.stringify({
        busy,
        windowMs,
        reason,
        early: early?.reason,
        saturated: saturated?.reason,
        nodes: leases.map(([node]) => node.name),
        judgeMs: Math.round(performance.now() - start),
      }),
    );
  }
  t.diagnostic(JSON.stringify({ windows, counts }));
  for (const [name, covered] of Object.entries({ yielded, fallback, recovered })) {
    await t.test(name, (t) => {
      if (!covered) t.skip(`not observed: ${JSON.stringify(counts)}`);
    });
  }
});
