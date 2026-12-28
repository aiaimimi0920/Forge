import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { runner } from '../server/scheduler.js';

const idOf = (letter) => `00000000-0000-4000-8000-00000000000${letter}`;

async function pool(t, size = 2) {
  const { db } = setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const environment = 'a'.repeat(64);
  const spec = {
    role: 'runner',
    trusted: true,
    location: 'local',
    profiles: ['standard'],
    types: ['standard'],
    languages: ['python'],
    memoryMB: 512,
  };
  const nodes = [0, 1, 2].map(() => db.create('identity', 'contest', spec));
  const version = db.create('version', 'contest', { hash: 'square' });
  const multi = db.create('version', 'contest', { hash: 'pair' });
  const point = { tier: 'official', input: '1', expected: '1', weight: 1 };
  db.read = async (hash) => ({ cases: Array(hash === 'pair' ? size : 1).fill(point), objectives: {} });
  db.put = async () => 'result';
  const job = (id, owner = 'burst') =>
    db.create(
      'job',
      'contest',
      {
        owner,
        state: 'queued',
        total: owner === 'burst' ? 1 : size,
        version: owner === 'burst' ? version.id : multi.id,
        arena: owner,
        stage: 'official',
        language: 'python',
        source: id,
        parts: {},
        attempts: {},
        leases: {},
        requirements: {
          profile: 'standard',
          type: 'standard',
          policy: 'local',
          memoryMB: 128,
          steps: 1,
          timeMs: 3000,
        },
      },
      idOf(id),
    );
  await db.save(...nodes, version, multi, job('a'));
  const identity = (i) => db.get('identity', nodes[i].id);
  const claim = async (i, hint = '300:400', env = environment, pressure) =>
    runner(
      db,
      await identity(i),
      'claim',
      { environment: env, profiles: ['standard'] },
      true,
      false,
      hint,
      pressure,
    );
  const finish = async (i, { job, index, token }, diagnostic) =>
    runner(db, await identity(i), 'result', {
      job,
      index,
      token,
      report: {
        status: diagnostic ? 'infra' : 'ok',
        score: diagnostic ? 0 : 1,
        ms: 1,
        cpu: 1,
        memory: 1,
        p95: 1,
        p99: 1,
        diagnostic,
      },
    });
  const get = (id) => db.get('job', idOf(id));
  return { claim, finish, get, db, job, tick: (ms) => (now += ms) };
}

async function rotation(t, slowHint = '2200:2300') {
  const fixture = await pool(t);
  const { db, job, claim, finish, tick } = fixture;
  await db.save(job('b'), job('c'), job('d', 'other'));
  const first = await claim(0, slowHint);
  assert.equal(first.job, idOf('a'));
  tick(1);
  const other = await claim(1);
  assert.equal(other.job, idOf('d'));
  await finish(1, other);
  tick(3999);
  return fixture;
}

async function doubleBuild(t, { quick = '300:400', pressure, age = 0 } = {}) {
  const fixture = await pool(t);
  const { db, job, claim, finish } = fixture;
  await finish(0, await claim(0));
  await db.save(job('b', 'pair'));
  fixture.tick(age);
  const first = await claim(1, quick, undefined, pressure);
  assert.equal(first.job, idOf('b'));
  const slow = (reason = 'io', hint = '2300:2200', env) => claim(0, hint, env, reason);
  return { ...fixture, first, slow };
}

test('pressure yields only the second cold point and never renews the 2 s window', async (t) => {
  const { slow, get, tick } = await doubleBuild(t);
  const before = await get('b');
  assert.equal(await slow(), null);
  tick(500);
  assert.equal(await slow('cpu'), null);
  tick(1499);
  assert.equal(await slow('memory'), null);
  assert.deepEqual(await get('b'), before);
  tick(1);
  const last = await slow();
  assert.equal(last.index, 1);
  assert.equal(last.pythonChecked, undefined);
  assert.deepEqual((await get('b')).attempts, { 0: 1, 1: 1 });
});

test('a new entrant can claim the pressured slot while the fast runner finishes', async (t) => {
  const { slow, get, db, job, finish, first, claim } = await doubleBuild(t);
  const before = await get('b');
  assert.equal(await slow(), null);
  await db.save(job('c'));
  assert.equal((await slow()).job, idOf('c'));
  assert.deepEqual(await get('b'), before);
  await finish(1, first);
  const last = await claim(1);
  assert.equal(last.index, 1);
  assert.equal(last.pythonChecked.job, first.job);
});

test('no busy build relief on weak evidence, other environments, retries or long tasks', async (t) => {
  for (const config of [
    { quick: '300' },
    { quick: '651:651' },
    { quick: '550:550', hint: '1500:1500' },
    { pressure: 'cpu' },
    { reason: '' },
    { reason: 'cpu', hint: '300:400' },
    { hint: '1499:2500' },
    { env: 'b'.repeat(64) },
    { age: 12000 },
    { change: 'retry' },
    { change: 'long' },
    { change: 'backlog' },
  ]) {
    const { reason, hint, env, change } = config;
    const { slow, get, db, tick } = await doubleBuild(t, config);
    const j = await get('b');
    if (change === 'retry') j.attempts[0] = 2;
    if (change === 'long') j.requirements.timeMs = 3001;
    if (change === 'backlog') j.total = 3;
    if (change) await db.save(j);
    tick(1);
    assert.equal((await slow(reason, hint, env))?.index, 1, JSON.stringify(config));
  }
});

test('an unrelated busy fast runner cannot stand in for the first point', async (t) => {
  const { db, job, claim, finish } = await pool(t);
  await finish(0, await claim(0));
  await db.save(job('b'));
  assert.equal((await claim(1)).job, idOf('b'));
  await db.save(job('c', 'pair'));
  assert.equal((await claim(2, '300')).job, idOf('c'));
  const last = await claim(0, '2500:2300', undefined, 'io');
  assert.equal(last.job, idOf('c'));
  assert.equal(last.index, 1);
});

test('the last cold point waits once without pressure; only a result can authorize reuse', async (t) => {
  for (const outcome of ['reclaim', 'result', 'busy']) {
    const { claim, finish, first, get, slow, tick } = await doubleBuild(t);
    const before = await get('b');
    tick(outcome === 'busy' ? 1999 : 700);
    let release;
    const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => {
      release = resolve;
    });
    const pending = slow('');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timer.mock.calls[0]?.arguments[1], 350);
    assert.deepEqual(await get('b'), before);
    tick(100);
    if (outcome !== 'busy') await finish(1, first);
    const next = outcome === 'reclaim' ? await claim(1) : null;
    tick(250);
    release();
    const fallback = await pending;
    assert.equal(!!fallback, !next);
    const last = next ?? fallback;
    assert.equal(last.index, 1);
    assert.equal(last.pythonChecked?.job, outcome === 'busy' ? undefined : first.job);
    assert.deepEqual((await get('b')).attempts, { 0: 1, 1: 1 });
    assert.equal(timer.mock.callCount(), 1);
    timer.mock.restore();
  }
});

test('no finishing grace outside the window, on weak evidence, retries or backlog', async (t) => {
  const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => resolve());
  for (const reason of ['early', 'late', 'weak', 'retry', 'environment', 'backlog']) {
    const { slow, get, db, job, tick } = await doubleBuild(t);
    const j = await get('b');
    if (reason === 'retry') j.attempts[0] = 2;
    if (reason === 'environment') j.leases[0].environment = 'b'.repeat(64);
    if (reason === 'backlog') await db.save(job('c'));
    await db.save(j);
    tick(reason === 'early' ? 699 : reason === 'late' ? 2000 : 800);
    assert.ok(await slow('', reason === 'weak' ? '2200' : undefined), reason);
    assert.equal(timer.mock.callCount(), 0, reason);
  }
});

test('a multi-point tail can wait once for its only active peer after clean matching results', async (t) => {
  for (const reason of ['fallback', 'two active', 'retry', 'environment', 'weak', 'late', 'backlog']) {
    const { claim, finish, get, job, db, tick } = await pool(t, 3);
    await finish(0, await claim(0));
    await db.save(job('b', 'multi'));
    const first = await claim(2, '400', reason === 'environment' ? 'b'.repeat(64) : undefined);
    if (reason !== 'two active') await finish(2, first);
    if (reason === 'retry') {
      const j = await get('b');
      j.attempts[0] = 2;
      await db.save(j);
    }
    const active = await claim(1, reason === 'weak' ? '300' : '300:400');
    assert.equal(active.index, 1);
    if (reason === 'backlog') await db.save(job('c', 'multi'));
    tick(reason === 'late' ? 2000 : 700);
    const timer = t.mock.method(globalThis, 'setTimeout', (resolve, ms) => {
      assert.equal(ms, 350);
      tick(ms);
      resolve();
    });
    const next = await claim(0, '2200:2300');
    assert.equal(timer.mock.callCount(), Number(reason === 'fallback'), reason);
    timer.mock.restore();
    assert.equal(next.index, 2);
    if (reason === 'fallback') {
      assert.equal(next.pythonChecked.job, first.job);
      tick(644 - 350); // The peer re-polled 644 ms after the slow claim in a loaded replay.
      await finish(1, active);
      assert.equal(await claim(1), null);
      assert.equal((await finish(0, next)).state, 'done');
      assert.deepEqual((await get('b')).attempts, { 0: 1, 1: 1, 2: 1 });
    }
  }
});

test('the last sibling waits once for the runner finishing its previous turn', async (t) => {
  for (const arrives of [true, false]) {
    const { db, job, claim, get, finish, tick } = await pool(t);
    await db.save(job('b'));
    const first = await claim(1);
    const before = await get('b');
    const age = arrives ? 700 : 3999;
    tick(age);
    let release;
    const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => {
      release = resolve;
    });
    const pending = claim(0, '2200:2300');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timer.mock.callCount(), 1);
    assert.equal(timer.mock.calls[0].arguments[1], 350);
    assert.deepEqual(await get('b'), before);
    if (arrives) {
      tick(100);
      await finish(1, first);
      assert.equal((await claim(1)).job, idOf('b'));
    }
    tick(arrives ? 250 : 350);
    release();
    assert.equal((await pending)?.job, arrives ? undefined : idOf('b'));
    assert.equal((await get('b')).queueMs, age + (arrives ? 100 : 350));
    assert.deepEqual((await get('b')).attempts, { 0: 1 });
    assert.equal(timer.mock.callCount(), 1);
    timer.mock.restore();
  }
});

test('a busy runner never delays an unrelated or unproven final submission', async (t) => {
  for (const reason of [
    'early',
    'late',
    'other owner',
    'arena',
    'version',
    'stage',
    'turn',
    'retry',
    'pressure',
    'one sample',
    'environment',
    'backlog',
    'expired',
  ]) {
    const { db, job, claim, get, tick } = await pool(t);
    await db.save(job('b'));
    await claim(
      1,
      reason === 'one sample' ? '350' : undefined,
      undefined,
      reason === 'pressure' ? 'io' : undefined,
    );
    tick(reason === 'early' ? 699 : reason === 'late' ? 4000 : 1000);
    const prior = await get('a');
    if (reason === 'other owner') prior.owner = 'other';
    if (reason === 'arena') prior.arena = 'other';
    if (reason === 'version') prior.version = 'other';
    if (reason === 'stage') prior.stage = 'dev';
    if (reason === 'turn') prior.leases[0].started--;
    if (reason === 'retry') prior.attempts[0] = 2;
    if (reason === 'environment') prior.leases[0].environment = 'b'.repeat(64);
    if (reason === 'expired') prior.leases[0].until = Date.now();
    if (reason === 'backlog') await db.save(job('c'));
    await db.save(prior);
    const timer = t.mock.method(globalThis, 'setTimeout', () => assert.fail(`unexpected wait: ${reason}`));
    assert.equal((await claim(0, '2200:2300')).job, idOf(reason === 'expired' ? 'a' : 'b'), reason);
    timer.mock.restore();
  }
});

test('one fast follow-up per slow lease, even with racing polls', async (t) => {
  const { claim, get } = await rotation(t);
  const prior = await get('a');
  const wave = await Promise.all([claim(1), claim(2)]);
  assert.deepEqual(wave.map((task) => task.job).sort(), [idOf('b'), idOf('d')]);
  assert.deepEqual(await get('a'), prior);
  assert.deepEqual((await get('b')).attempts, { 0: 1 });
  assert.equal((await get('b')).queueMs, 4000);
  assert.deepEqual((await get('c')).attempts, {});
});

test('a slow lease cannot lend the same turn again once its follow-up finishes', async (t) => {
  const { claim, finish, get, tick } = await rotation(t);
  const next = await claim(1);
  assert.equal(next.job, idOf('b'));
  await finish(1, next);
  tick(4000);
  assert.equal((await claim(1)).job, idOf('d'));
  assert.deepEqual((await get('c')).attempts, {});
});

test('no extra turn across the wait, telemetry, environment, contest or retry boundaries', async (t) => {
  const hints = { one: '2300', ratio: '1600:1600' };
  const cases = ['early', 'stale', 'one', 'near', 'ratio', 'busy', 'env', 'arena', 'retry', 'new', 'tied'];
  for (const reason of cases) {
    const { claim, db, job, get, tick } = await rotation(t, hints[reason]);
    if (reason === 'early') tick(-1);
    if (reason === 'stale') tick(26000);
    if (reason === 'arena') await db.save({ ...(await get('b')), arena: 'different' });
    if (reason === 'retry') await db.save({ ...(await get('d')), attempts: { 0: 1, 1: 1 } });
    if (reason === 'new') await db.save(job('e', 'newcomer'));
    if (reason === 'tied') await db.save({ ...(await get('d')), lastClaimedAt: (await get('b')).queueTurn });
    const task = await claim(
      1,
      reason === 'near' ? '900:900' : reason === 'ratio' ? '600:600' : undefined,
      reason === 'env' ? 'b'.repeat(64) : undefined,
      reason === 'busy' ? 'io' : undefined,
    );
    assert.equal(task.job, idOf('d'), reason);
    assert.deepEqual((await get('b')).attempts, {});
  }
});

const timeout = 'sandbox startup deadline exceeded';

async function stalled(t, reason) {
  const fixture = await pool(t);
  const { db, job, claim, finish, tick } = fixture;
  const first = await claim(0);
  tick(8000);
  await db.save(job('b'));
  const hints = { slow: '651:651', one: '350', absent: '' };
  const busy = await claim(1, hints[reason], undefined, reason === 'pressure' ? 'io' : undefined);
  assert.equal(busy.job, idOf('b'));
  if (reason === 'stale') tick(10000);
  const diagnostic = reason === 'other' ? timeout + ' extra' : timeout;
  assert.deepEqual(await finish(0, first, diagnostic), { retry: true });
  return { ...fixture, busy };
}

test('a startup timeout allows a busy fast peer to take attempt two without reserving it', async (t) => {
  const { claim, finish, get, busy, tick } = await stalled(t);
  const pending = await get('a');
  assert.equal(await claim(0, '8000'), null);
  tick(500);
  assert.equal(await claim(0, '8000'), null);
  assert.deepEqual(await get('a'), pending);
  await finish(1, busy);
  const retry = await claim(1);
  assert.equal(retry.job, idOf('a'));
  assert.ok(!('startupTimeout' in (await get('a')).leases[0]));
  assert.deepEqual((await get('a')).attempts, { 0: 2 });
});

test('busy-peer relief never waits past 2 s or relies on weak evidence', async (t) => {
  for (const reason of ['limit', 'other', 'pressure', 'absent', 'one', 'slow', 'stale', 'pinned', 'long']) {
    const { claim, get, db, tick } = await stalled(t, reason);
    if (reason === 'limit') {
      tick(1999);
      assert.equal(await claim(0, '8000'), null);
      tick(1);
    }
    if (reason === 'pinned' || reason === 'long') {
      const j = await get(reason === 'long' ? 'b' : 'a');
      if (reason === 'long') j.requirements.timeMs = 3001;
      else j.requirements.node = j.leases[0].runner;
      await db.save(j);
    }
    assert.equal((await claim(0, '8000'))?.job, idOf('a'), reason);
  }
});

test('relief follows the failed point, not the host or repeated failure on the same runner', async (t) => {
  const { claim, get, db, job, tick, finish } = await stalled(t);
  const pending = await get('a');
  await db.save(job('c'));
  const fresh = await claim(0, '8000');
  assert.equal(fresh.job, idOf('c'));
  assert.deepEqual(await get('a'), pending);
  await finish(0, fresh);
  tick(2000);
  const second = await claim(0, '8000');
  assert.equal(second.job, idOf('a'));
  assert.deepEqual(await finish(0, second, timeout), { retry: true });
  assert.equal((await claim(0, '8000:8000')).job, idOf('a'));
  assert.deepEqual((await get('a')).attempts, { 0: 3 });
});

async function lastChance(t, reason) {
  const fixture = await pool(t);
  const { db, job, claim, finish, tick } = fixture;
  const first = await claim(0);
  tick(8000);
  await finish(0, first, timeout);
  const second = await claim(1);
  tick(8000);
  // Outside the initial 12 s spare-capacity rule, still a short job.
  await db.save({ ...job('b'), created: Date.now() - 12000 });
  const busy = await claim(
    2,
    reason === 'slow' ? '651:651' : undefined,
    undefined,
    reason === 'io' ? 'io' : undefined,
  );
  assert.equal(busy.job, idOf('b'));
  if (reason === 'stale') tick(10000);
  assert.deepEqual(await finish(1, second, reason === 'other' ? 'other' : timeout), { retry: true });
  return { ...fixture, busy };
}

test('two failed runners leave the last attempt to a finishing third runner', async (t) => {
  const { claim, finish, busy, tick, get } = await lastChance(t);
  const before = await get('a');
  for (const delay of [0, 500, 1499]) {
    tick(delay);
    const attempts = await Promise.all([claim(0), claim(1)]);
    assert.deepEqual(
      attempts.map((task) => task?.job),
      [undefined, undefined],
    );
    assert.deepEqual(await get('a'), before);
  }
  await finish(2, busy);
  const last = await claim(2);
  assert.deepEqual([last.job, last.index, last.pythonChecked], [idOf('a'), 0, undefined]);
  const leased = await get('a');
  assert.deepEqual(leased.attempts, { 0: 3 });
  assert.deepEqual(
    leased.handoffs.map((h) => h.reason),
    ['infra', 'infra'],
  );
  assert.ok(!('startupTimeout' in leased.leases[0]));
  await finish(2, last);
  assert.equal((await get('a')).state, 'done');
});

test('the second failed runner also yields when the first one is paused', async (t) => {
  const { db, get, claim, tick } = await lastChance(t);
  const before = await get('a');
  const first = await db.get('identity', before.leases[0].firstInfra);
  await db.save({ ...first, paused: true });
  assert.equal((await claim(1))?.job, undefined);
  assert.deepEqual(await get('a'), before);
  tick(2000);
  assert.equal((await claim(1))?.job, idOf('a'));
});

test('no last-attempt delay after 2 s, other faults or weak third-runner evidence', async (t) => {
  for (const reason of ['limit', 'other', 'slow', 'io', 'stale']) {
    const { claim, tick, get } = await lastChance(t, reason);
    if (reason === 'limit') tick(2000);
    assert.equal((await claim(0))?.job, idOf('a'), reason);
    assert.deepEqual((await get('a')).attempts, { 0: 3 });
  }
});

test('a busy first failed runner is not a fresh alternative for the second', async (t) => {
  const { db, job, claim, finish, tick } = await pool(t);
  await finish(0, await claim(0), timeout);
  const second = await claim(1);
  tick(8000);
  await db.save(job('b'));
  assert.equal((await claim(0)).job, idOf('b'));
  await finish(1, second, timeout);
  assert.equal((await claim(1))?.job, idOf('a'));
});
