import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

// Exercise the real turn transfer, not a manually edited job. Complete the
// first submission outside the timed race; all three sources must be cold.
export async function burstTail(submit, finished, fast, variant) {
  // Four timed triples use the entrant's entire 12-submission allowance.
  const user = Number.isInteger(variant) ? 4 : 5;
  const first = await submit(user, 1, `first-${variant}`);
  const ids = [await submit(user, 1, `middle-${variant}`), await submit(user, 1, `last-${variant}`)];
  const task = await fast.node.claim(fast.startup);
  assert.equal(task.job, first);
  assert.equal(await fast.node.judge(task), 'built');
  await finished([first]);
  return ids;
}

async function samplePair(t, submit, slow, fast) {
  const samples = {};
  for (const node of [slow, fast]) {
    const id = await submit(6, 1, `prime-${node.name}`);
    const task = await node.claim();
    assert.equal(task.job, id);
    const startups = (samples[node.name] = []);
    assert.equal(await node.judge(task, { startups }), 'built');
    assert.equal(startups.length, 2);
  }
  t.diagnostic(JSON.stringify({ measured: samples }));
  const [a, b] = samples[slow.name];
  const average = ([x, y]) => Math.round((x + y) / 2);
  const quick = average(samples[fast.name]);
  if (
    Math.min(a, b) < 1500 ||
    Math.min(a, b) >= 4000 ||
    quick <= 0 ||
    quick > 650 ||
    3 * quick > average([a, b])
  )
    return;
  return samples;
}

export async function finishingPeer(t, pool, recorded, count = 1) {
  const {
    nodes: [desktop, slow, fast],
    submit,
    poll,
  } = await pool(t, true, recorded ? [count] : [1, count]);
  const samples = recorded ?? (await samplePair(t, submit, slow, fast));
  if (!samples) return t.skip('measured pair does not meet the startup thresholds');
  const quick = samples.wsl.join(':');
  const earliest = 2 * Math.round((samples.wsl[0] + samples.wsl[1]) / 2) + 18;
  const rounds = [false, true, true, false];
  if (count === 3) rounds.push(true); // The fifth round withholds the fast re-poll.
  for (const [i, paired] of rounds.entries()) {
    const fallback = i === 4;
    const began = performance.now();
    const first = await submit(0, count, `first-${i}`);
    const last = count > 1 ? first : await submit(0, 1, `last-${i}`);
    // The third runner supplies the initial proof but no idle speed hint.
    // Both contenders must run the final case with the same shared check.
    if (count === 3) {
      const initial = await desktop.claim();
      assert.deepEqual([initial.job, initial.index], [first, 0]);
      assert.equal(await desktop.judge(initial), 'built');
    }
    const task = await fast.claim(quick);
    assert.equal(task.job, first);
    assert.equal(task.index, count === 3 ? 1 : 0);
    const claimed = performance.now();
    let start, signal, claimMs, check, repollMs, repollReturnedMs;
    const ready = new Promise((resolve) => {
      signal = resolve;
    });
    async function compete(node, hint) {
      if (node === fast) repollMs = Math.round(performance.now() - start);
      const next = await node.claim(hint);
      if (node === fast) repollReturnedMs = Math.round(performance.now() - start);
      if (!next) return null;
      claimMs = Math.round(performance.now() - start);
      assert.equal(next.job, last);
      assert.equal(next.index, count - 1);
      check = await node.judge(next);
      return node.name;
    }
    const beforeResult = async () => {
      if (count > 1 && performance.now() - claimed < earliest)
        await wait(earliest - (performance.now() - claimed));
      start = performance.now();
      signal();
      await wait(100);
    };
    const previous = fast.judge(task, { beforeResult });
    const winners = (
      await Promise.all([
        ready.then(() => compete(slow, samples.linux.slice(paired ? 0 : 1).join(':'))),
        previous.then((check) => {
          assert.equal(check, count === 3 ? 'shared' : 'built');
          return fallback ? null : compete(fast, quick);
        }),
      ])
    ).filter(Boolean);
    const result = await poll(last);
    const elapsed = Math.round(performance.now() - start);
    const age = Math.round(start - claimed);
    const totalMs = Math.round(performance.now() - began);
    t.diagnostic(
      JSON.stringify({
        paired,
        fallback,
        age,
        winners,
        check,
        claimMs,
        repollMs,
        repollReturnedMs,
        elapsed,
        totalMs,
        queueMs: result.queueMs,
      }),
    );
    assert.equal((await poll(first)).state, 'done');
    assert.equal(result.state, 'done');
    assert.equal(result.completed, count);
    assert.deepEqual(result.dispatch.handoffs, []);
    if (fallback) assert.ok(claimMs >= 345);
    assert.deepEqual(winners, [paired && !fallback ? fast.name : slow.name]);
    assert.equal(check, count === 3 ? 'shared' : count === 2 && paired ? 'local' : 'built');
  }
}

// Only these two runners poll. An idle third runner would already absorb the
// remaining demand, masking whether a busy peer can avoid the second build.
export async function pressureWave(t, pool, name, recorded) {
  const { nodes, submit, poll } = await pool(t, true, [2]);
  const fast = nodes.find((node) => node.name === name);
  const slow = nodes.find((node) => node.name === 'linux');
  for (const [i, paired] of [false, true, true, false].entries()) {
    const job = await submit(3, 2, `pressure-${i}`);
    const start = performance.now();
    const first = await fast.claim(recorded[name].slice(paired ? 0 : 1).join(':'));
    assert.equal(first.job, job);
    assert.equal(first.index, 0);
    const second = await slow.claim(recorded.linux.join(':'), 'io');
    const claimMs = Math.round(performance.now() - start);
    const checks = await Promise.all([fast.judge(first), second ? slow.judge(second) : null]);
    const last = second ?? (await fast.claim(recorded[name].join(':')));
    assert.equal(last.job, job);
    assert.equal(last.index, 1);
    if (!second) checks[1] = await fast.judge(last);
    const result = await poll(job);
    const elapsed = Math.round(performance.now() - start);
    t.diagnostic(JSON.stringify({ name, paired, claimMs, checks, elapsed }));
    assert.equal(result.state, 'done');
    assert.equal(result.completed, 2);
    assert.deepEqual(result.dispatch.handoffs, []);
    assert.deepEqual(checks, ['built', paired ? 'local' : 'built']);
  }
}
