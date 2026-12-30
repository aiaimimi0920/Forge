import assert from 'node:assert/strict';
import test from 'node:test';
import { carryTurn, orderQueue } from '../../Orchestrator/apps/orch-compute/placement.js';
import { pendingJobs } from './orch-fixture.js';
import { setup } from './database.js';
import { simulate, unit } from './orch-fixture.js';

async function tailPool(t) {
  const { db } = setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const environment = 'a'.repeat(64);
  const settings = {
    trusted: true,
    location: 'local',
    profiles: ['standard'],
    types: ['standard'],
    languages: ['python', 'cpp'],
    memoryMB: 512,
  };
  const local = db.create('fixtureUnit', 'contest', settings);
  const peer = db.create('fixtureUnit', 'contest', settings);
  const version = db.create('version', 'contest', { hash: 'problem' });
  await db.save(local, peer, version);
  const point = { tier: 'official', input: '1', expected: '1' };
  db.read = async (hash) => (hash === 'problem' ? { cases: [point, point] } : { language: 'python' });
  const claim = async (node, startup, other = {}, pressure) =>
    simulate(
      db,
      await db.get('fixtureUnit', node.id),
      'claim',
      { environment, profiles: ['standard'], ...other },
      true,
      false,
      startup,
      pressure,
    );
  const fast = (hint = '350:450', other) => claim(peer, hint, other);
  const second = async (hint = '300:400', other) => {
    const node = db.create('fixtureUnit', 'contest', settings);
    await db.save(node);
    const poll = () => claim(node, hint, other);
    assert.equal(await poll(), null);
    return poll;
  };
  const slow = (hint = '1800:2300', pressure) => claim(local, hint, {}, pressure);
  const add = async (changes = {}) => {
    const j = waiting(db, crypto.randomUUID(), 'owner');
    Object.assign(j, {
      arena: 'arena',
      stage: 'official',
      version: version.id,
      source: 'b'.repeat(64),
      language: 'python',
      requirements: {
        type: 'standard',
        profile: 'standard',
        memoryMB: 128,
        steps: 1,
        policy: 'local',
        timeMs: 3000,
      },
      ...changes,
    });
    await db.save(j);
    return j;
  };
  return { db, fast, second, slow, add, local, peer, tick: (ms) => (now += ms) };
}

async function holdGrace(t, slow) {
  let release;
  const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => {
    release = resolve;
  });
  const pending = slow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timer.mock.callCount(), 1);
  assert.equal(timer.mock.calls[0].arguments[1], 350);
  return { pending, release, timer };
}

test('a faster idle unitId can take the last short job before a slower poll returns', async (t) => {
  const { db, fast, slow, add } = await tailPool(t);
  await fast();
  const job = await add();
  const { pending, release } = await holdGrace(t, slow);
  assert.deepEqual(await db.get('job', job.id), job);
  assert.equal((await fast()).job, job.id);
  release();
  assert.equal(await pending, null);
  assert.deepEqual((await db.get('job', job.id)).attempts, { 0: 1 });
});

test('pressure yields first, then allows one bounded grace only for a measured short tail', async (t) => {
  for (const [age, hint, pressure, waits] of [
    [11999, '2000:2500', 'io', 0],
    [12000, '2000:2500', 'io', 1],
    [29999, '4000:5000', undefined, 1],
    [30000, '4000:5000', 'cpu', 0],
    [12000, '200:4000', 'memory', 0],
  ]) {
    const { db, fast, slow, add } = await tailPool(t);
    await fast();
    const job = await add({ created: Date.now() - age });
    const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => resolve());
    const task = await slow(hint, pressure);
    assert.equal(timer.mock.callCount(), waits, `${age} ms, ${hint}`);
    if (waits) assert.equal(timer.mock.calls[0].arguments[1], 350);
    timer.mock.restore();
    assert.equal(task?.job, age < 12000 ? undefined : job.id);
    assert.deepEqual((await db.get('job', job.id)).attempts, task ? { 0: 1 } : {});
  }
});

test('two short points get one shared grace, then the slower node picks up any remainder', async (t) => {
  for (const both of [false, true]) {
    const { db, fast, second, slow, add } = await tailPool(t);
    await fast();
    const other = await second();
    const job = await add({ total: 2 });
    const { pending, release, timer } = await holdGrace(t, slow);
    assert.deepEqual((await db.get('job', job.id)).attempts, {});
    assert.equal((await fast()).index, 0);
    if (both) assert.equal((await other()).index, 1);
    release();
    assert.equal((await pending)?.index, both ? undefined : 1);
    assert.deepEqual((await db.get('job', job.id)).attempts, { 0: 1, 1: 1 });
    assert.equal(timer.mock.callCount(), 1);
    timer.mock.restore();
  }
});

test('two entrants share a single grace without changing turns', (t) => pairedGrace(t, false));
test('the last two siblings share one grace and yield to a new entrant after the first lease', (t) =>
  pairedGrace(t, true));

async function pairedGrace(t, burst) {
  for (const arrivals of burst ? [0, 1, 2, 'new'] : [0, 1, 2]) {
    const { db, fast, second, slow, add, tick } = await tailPool(t);
    await fast();
    const other = await second();
    const a = await add();
    tick(1);
    const b = await add({ owner: burst ? a.owner : 'other' });
    if (burst) await db.save(Object.assign(a, { queueTurn: Date.now() }));
    const { pending, release, timer } = await holdGrace(t, slow);
    for (const job of [a, b]) assert.deepEqual(await db.get('job', job.id), job);
    if (arrivals) assert.equal((await fast()).job, a.id);
    if (arrivals === 2) assert.equal((await other()).job, b.id);
    const newcomer = arrivals === 'new' && (await add({ owner: 'new' }));
    release();
    assert.equal((await pending)?.job, newcomer ? newcomer.id : [a.id, b.id, undefined][arrivals]);
    assert.deepEqual((await db.get('job', a.id)).attempts, { 0: 1 });
    assert.deepEqual((await db.get('job', b.id)).attempts, arrivals && !newcomer ? { 0: 1 } : {});
    assert.equal(timer.mock.callCount(), 1);
    timer.mock.restore();
  }
}

test('two cold jobs need two interchangeable fast peers and the same contest round', async (t) => {
  for (const reason of [
    'same user',
    'late sibling',
    'arena',
    'version',
    'stage',
    'expired',
    'old',
    'pinned',
    'profile',
    'incompatible',
    'one fast',
    'three jobs',
    'three points',
    'long',
    'language',
  ]) {
    const { db, fast, second, slow, add, tick, peer, local } = await tailPool(t);
    await fast();
    await second(reason === 'one fast' ? '1200:1400' : undefined);
    const a = await add();
    tick(1);
    const b = await add({
      owner: 'other',
      ...(reason === 'old' ? { created: Date.now() - 30000, queueTurn: Date.now() } : {}),
    });
    if (reason === 'same user' || reason === 'late sibling') b.owner = a.owner;
    if (reason === 'late sibling') await db.save({ ...a, queueTurn: a.created });
    if (reason === 'arena') b.arena = 'other';
    if (reason === 'version') b.version = 'other';
    if (reason === 'stage') b.stage = 'dev';
    if (reason === 'expired') b.attempts[0] = 1;
    if (reason === 'pinned') b.requirements.node = local.id;
    if (reason === 'profile') b.requirements.profile = 'native';
    if (reason === 'incompatible') {
      const n = await db.get('fixtureUnit', peer.id);
      await db.save({ ...n, memoryMB: 128 });
      b.requirements.memoryMB = 256;
    }
    if (reason === 'three jobs') await add({ owner: 'third' });
    if (reason === 'three points') b.total = 2;
    if (reason === 'long') b.requirements.timeMs = 3001;
    if (reason === 'language') b.language = 'cpp';
    await db.save(b);
    const timer = t.mock.method(globalThis, 'setTimeout', () => assert.fail(`unexpected wait: ${reason}`));
    assert.equal((await slow()).job, a.id, reason);
    timer.mock.restore();
  }
});

test('two-point grace requires both healthy slots, no other queue or pending retry', async (t) => {
  for (const reason of ['slower', 'stale', 'retry', 'backlog', 'three']) {
    const { fast, second, slow, add, tick } = await tailPool(t);
    await second(reason === 'slower' ? '900:900' : undefined);
    if (reason === 'stale') tick(10000);
    await fast();
    const job = await add({
      total: reason === 'three' ? 3 : 2,
      attempts: reason === 'retry' ? { 1: 1 } : {},
    });
    if (reason === 'backlog') {
      tick(1);
      await add();
    }
    const timer = t.mock.method(globalThis, 'setTimeout', () => assert.fail(`unexpected wait: ${reason}`));
    assert.equal((await slow()).job, job.id, reason);
    timer.mock.restore();
  }
});

test('one grace only: fall back in the same request and never cross a pause or cancellation', async (t) => {
  let release;
  const timer = t.mock.method(globalThis, 'setTimeout', (resolve) => {
    release = resolve;
  });
  for (const action of ['fallback', 'pause', 'cancel', 'conflict']) {
    const { db, fast, slow, add, local } = await tailPool(t);
    await fast();
    const job = await add();
    timer.mock.resetCalls();
    const pending = slow();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timer.mock.callCount(), 1);
    if (action === 'pause') await db.save({ ...(await db.get('fixtureUnit', local.id)), paused: true });
    if (action === 'cancel') await db.save({ ...job, state: 'cancelled' });
    if (action === 'conflict') {
      const save = db.save;
      t.mock.method(
        db,
        'save',
        async (...rows) => {
          await save({ ...job, note: 'newer' });
          return save(...rows);
        },
        { times: 1 },
      );
    }
    release();
    const allowed = action === 'fallback' || action === 'conflict';
    if (action === 'pause') assert.equal(await pending, null);
    else assert.equal((await pending)?.job, allowed ? job.id : undefined);
    assert.equal(timer.mock.callCount(), 1);
    const current = await db.get('job', job.id);
    assert.deepEqual(current.attempts, allowed ? { 0: 1 } : {});
    if (action === 'conflict') assert.equal(current.note, 'newer');
  }
});

test('no grace on backlog, insufficient evidence, unhealthy peers, retries or pinned work', async (t) => {
  for (const reason of [
    'backlog',
    'parallel',
    'missing',
    'single',
    'spike',
    'near',
    'ratio',
    'profile',
    'stale',
    'environment',
    'pressure',
    'busy',
    'retry',
    'pinned',
    'old',
    'cpp',
    'long',
    'final',
  ]) {
    const { db, fast, slow, add, local, peer, tick } = await tailPool(t);
    if (reason !== 'missing')
      await fast(
        reason === 'single' ? '300' : reason === 'near' ? '900:900' : '350:400',
        reason === 'environment'
          ? { environment: 'c'.repeat(64) }
          : reason === 'profile'
            ? { profiles: ['other'] }
            : {},
      );
    if (reason === 'ratio') await fast('600:600');
    if (reason === 'pressure') {
      const n = await db.get('fixtureUnit', peer.id);
      n.inventory.pressure = 'memory';
      await db.save(n);
    }
    if (reason === 'busy') {
      await add();
      await fast();
    }
    if (reason === 'stale') tick(10000);
    const job = await add(reason === 'old' ? { created: Date.now() - 30000 } : {});
    if (reason === 'backlog') {
      tick(1);
      await add();
    }
    if (reason === 'parallel') job.total = 2;
    if (reason === 'retry') job.attempts[0] = 1;
    if (reason === 'pinned') job.requirements.node = local.id;
    if (reason === 'cpp') job.language = 'cpp';
    if (reason === 'long') job.requirements.timeMs = 3001;
    if (reason === 'final') {
      job.stage = 'final';
      db.read = async () => ({ cases: [{ tier: 'final', input: '1', expected: '1' }] });
    }
    await db.save(job);
    const hint = reason === 'spike' ? '200:3600' : reason === 'ratio' ? '1500:1600' : undefined;
    const timer = t.mock.method(globalThis, 'setTimeout', () => assert.fail(`unexpected wait: ${reason}`));
    assert.equal((await slow(hint))?.job, job.id, reason);
    timer.mock.restore();
  }
});

test('the first failed owner yields only for a fresh alternative on the same point', async (t) => {
  for (const reason of [
    'deadline',
    'none',
    'busy',
    'slow',
    'profile',
    'offline',
    'first expired',
    'second expired',
    'alone',
  ]) {
    const { db, fast, second, slow, add, local, peer, tick } = await tailPool(t);
    const job = await add();
    const first = () => slow('300:400');
    async function fail(node, task) {
      const { job, index, token } = task;
      const report = { status: 'infra', score: 0, ms: 0, cpu: 0, memory: 0, p95: 0, p99: 0 };
      const reply = await simulate(db, await db.get('fixtureUnit', node.id), 'result', {
        job,
        index,
        token,
        report,
      });
      assert.deepEqual(reply, { retry: true });
    }
    const a = await first();
    if (reason === 'first expired') tick(45000);
    else await fail(local, a);
    const b = reason === 'alone' ? await first() : await fast();
    assert.equal(b.index, a.index);
    assert.ok(!('firstInfra' in b));
    if (reason === 'second expired') tick(44999);
    if (!['none', 'alone'].includes(reason)) {
      const spare = await second(
        reason === 'slow' ? '4500:5100' : undefined,
        reason === 'profile' ? { profiles: ['other'] } : {},
      );
      if (reason === 'busy') {
        const other = await add();
        assert.equal((await spare()).job, other.id);
      }
    }
    if (reason === 'offline') tick(30000);
    if (reason === 'second expired') tick(1);
    else await fail(reason === 'alone' ? local : peer, b);
    const pending = await db.get('job', job.id);
    if (reason !== 'second expired') assert.ok(!pending.leases[0].token);
    if (reason === 'deadline') {
      tick(11999);
      assert.equal(await first(), null);
      assert.equal(await fast(), null);
      assert.deepEqual(await db.get('job', job.id), pending);
      tick(1);
    }
    const last = await first();
    assert.equal(last?.job, job.id, reason);
    assert.equal(last.index, a.index);
    assert.ok(!('firstInfra' in last));
    const row = await db.get('job', job.id);
    assert.deepEqual(row.attempts, { 0: 3 });
    assert.ok(!('firstInfra' in row.leases[0]));
  }
});

function waiting(db, id, owner, project = 'contest') {
  return db.create(
    'job',
    project,
    { owner, state: 'queued', total: 1, parts: {}, leases: {}, attempts: {} },
    id,
  );
}

test('turns stay within a project and an unserved entrant wins an exact timestamp tie', async (t) => {
  const { db } = setup(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const head = waiting(db, 'a', 'burst');
  const foreign = waiting(db, 'b', 'burst', 'second');
  const next = waiting(db, 'c', 'burst');
  const other = waiting(db, 'd', 'new');
  await db.save(head, foreign, next, other);
  const jobs = await pendingJobs(db, ['contest', 'second']);
  head.state = 'running';
  head.leases[0] = { until: now + 45000 };
  const [turn] = carryTurn([head, ...jobs.slice(1)], head, now);
  assert.deepEqual(turn, { ...next, queueTurn: now });
  await db.save(head, turn);
  const queue = await pendingJobs(db, ['contest', 'second']);
  await orderQueue(queue, now, null, []);
  assert.deepEqual(
    queue.map((j) => j.id),
    ['b', 'd', 'a', 'c'],
  );
  head.state = 'done';
  head.leases = {};
  await db.save(head);
  const remaining = await pendingJobs(db, ['contest']);
  await orderQueue(remaining, now, null, []);
  assert.deepEqual(
    remaining.map((j) => j.id),
    ['d', 'c'],
  );
  const { parts, leases, attempts, ...summary } = next;
  assert.deepEqual((await db.trials('contest', ['c']))[0], { ...summary, rev: turn.rev });
});

test('a waiting submission cancelled during assignment rolls back the lease and node update', async (t) => {
  const { db } = setup(t);
  const head = waiting(db, 'first', 'same');
  const next = waiting(db, 'second', 'same');
  const node = db.create('fixtureUnit', 'contest', {});
  await db.save(head, next, node);
  const now = Date.now();
  const leased = { ...head, state: 'running', leases: { 0: { until: now + 45000 } }, attempts: { 0: 1 } };
  const updates = carryTurn([leased, next], leased, now);
  await db.save({ ...next, state: 'cancelled' });
  await assert.rejects(db.save(leased, { ...node, seen: now }, ...updates), { status: 409 });
  assert.deepEqual(await db.get('job', head.id), head);
  assert.deepEqual(await db.get('fixtureUnit', node.id), node);
  assert.equal((await db.get('job', next.id)).state, 'cancelled');
  const retry = await pendingJobs(db, ['contest']);
  assert.deepEqual(retry, [head]);
  Object.assign(retry[0], leased);
  assert.deepEqual(carryTurn(retry, retry[0], now), []);
});

test('Python syntax reuse requires an accepted point of this job in the exact claiming environment', async (t) => {
  const { db } = setup(t);
  const environment = 'a'.repeat(64);
  const sourceHash = 'b'.repeat(64);
  const node = db.create('fixtureUnit', 'contest', {
    trusted: true,
    location: 'local',
    profiles: ['standard'],
    types: ['standard'],
    languages: ['python', 'cpp'],
    memoryMB: 512,
  });
  const requirements = { type: 'standard', profile: 'standard', memoryMB: 128, steps: 1, policy: 'local' };
  const version = db.create('version', 'contest', { hash: 'problem' });
  await db.save(node, version);
  const point = { tier: 'official', input: '1', expected: '1' };
  db.read = async (hash) =>
    hash === 'problem' ? { ...requirements, cases: [point, point] } : { language: 'python' };
  for (const reason of ['first', 'different', 'legacy', 'retry', 'wrong', 'cpp', 'short-label', 'match']) {
    const prior = { unitId: 'previous', environment, status: reason === 'wrong' ? 'wrong' : 'ok' };
    const job = db.create('job', 'contest', {
      owner: 'user',
      stage: 'official',
      version: version.id,
      source: sourceHash,
      requirements,
      language: reason === 'cpp' ? 'cpp' : 'python',
      state: 'running',
      total: 2,
      parts: reason === 'first' ? {} : { 0: prior },
      leases: {},
      attempts: reason === 'retry' ? { 1: 1 } : {},
    });
    const label = reason === 'different' ? 'c'.repeat(64) : reason === 'short-label' ? 'local' : environment;
    if (reason === 'short-label') prior.environment = label;
    await db.save(job);
    const task = await simulate(
      db,
      await db.get('fixtureUnit', node.id),
      'claim',
      { environment: label, profiles: ['standard'] },
      reason !== 'legacy',
    );
    assert.equal(task.job, job.id);
    assert.deepEqual(
      task.pythonChecked,
      reason === 'match' ? { job: job.id, environment, sourceHash } : undefined,
      reason,
    );
    await db.save({ ...(await db.get('job', job.id)), state: 'cancelled', leases: {} });
  }
});
