import test from 'node:test';
import assert from 'node:assert/strict';
import { arenaApi } from '../server/arena.js';
import { timingNote } from '../web/execution.js';
import { setup } from './database.js';

const part = (runner = 'private-node', environment = 'private-image', jitter = 0) => ({
  status: 'ok',
  runner,
  environment,
  metrics: { jitter },
  detail: 'private-detail',
});

async function fixture(t, options = {}) {
  const { db, env } = setup(t);
  const objects = new Map();
  env.STORE = { put: (k, v) => objects.set(k, v), get: (k) => ({ text: () => objects.get(k) }) };
  const scope = crypto.randomUUID();
  const user = { id: 'owner', scope, role: 'member' };
  const admin = { id: 'admin', role: 'admin' };
  const hash = await db.put({
    type: 'standard',
    repeat: 3,
    cases: [
      { tier: 'official', weight: 3 },
      { tier: 'dev', weight: 99 },
      { tier: 'official', weight: 1 },
    ],
    ...options,
  });
  const version = db.create('version', scope, { hash });
  const arena = db.create('arena', scope, { sharing: 'open', version: version.id });
  await db.save(version, arena);
  const job = (changes) =>
    db.save(
      db.create('job', scope, {
        version: version.id,
        arena: arena.id,
        stage: 'official',
        state: 'done',
        owner: user.id,
        language: 'python',
        total: 2,
        parts: { 0: part(), 1: part() },
        ...changes,
      }),
    );
  const base = await job();
  const compare = (candidate, who = user, left = base) =>
    arenaApi(db, who, 'timing', { base: left.id, candidate: candidate.id });
  return { compare, job, base, admin, user };
}

test('timing requires both submissions to be owned, even when the contest shares source', async (t) => {
  const { compare, job, base, user, admin } = await fixture(t);
  const other = await job({ owner: 'other' });
  await assert.rejects(compare(other), { status: 403 });
  await assert.rejects(compare(base, user, other), { status: 403 });
  await assert.rejects(compare(await job(), { ...user, scope: 'other' }), { status: 403 });
  await assert.rejects(compare(await job(), { role: 'guest' }), { status: 403 });
  assert.equal((await compare(other, admin)).placement, 'same');
  await assert.rejects(compare(base), { status: 422 });
  for (const change of [
    { stage: 'dev' },
    { language: 'rust' },
    { arena: 'other' },
    { version: 'other' },
    { state: 'failed' },
    { state: 'running' },
  ])
    await assert.rejects(compare(await job(change)), { status: 422 });
  await assert.rejects(compare(await job({ stage: 'final' }), admin, await job({ stage: 'final' })), {
    status: 422,
  });
});

test('timing compares accepted node and environment separately, not just node counts', async (t) => {
  const { compare, job } = await fixture(t);
  const otherNode = part('second');
  const otherEnvironment = part(undefined, 'second');
  for (const [one, two, expected, text] of [
    [part(), part(), 'same', '上报环境一致'],
    [otherNode, otherNode, 'differentNode', '不同节点'],
    [otherEnvironment, otherEnvironment, 'differentEnvironment', '上报环境不同'],
    [part(), otherNode, 'mixed', '多个执行节点'],
    [part(), otherEnvironment, 'mixed', '多个执行节点'],
    [part(), part(null), 'unknown', '无法确认'],
    [part(), part(undefined, null), 'unknown', '无法确认'],
  ]) {
    const result = await compare(await job({ parts: { 0: one, 1: two } }));
    assert.deepEqual(result, {
      placement: expected,
      repeat: 3,
      warmup: false,
      pinned: false,
      jitter: { base: 0, candidate: 0 },
    });
    assert.ok(timingNote(result, {}, {}).includes(text));
  }
});

test('configured repeats distinguish weighted per-case jitter from missing or invalid data', async (t) => {
  const { compare, job } = await fixture(t, { type: 'benchmark', node: 'private-node', repeat: 7 });
  const weighted = await compare(await job({ parts: { 0: part(), 1: part(undefined, undefined, 5) } }));
  assert.deepEqual(weighted, {
    placement: 'same',
    repeat: 7,
    warmup: true,
    pinned: true,
    jitter: { base: 0, candidate: 1.25 },
  });
  assert.match(timingNote(weighted, {}, {}), /固定节点，每点预热 1 次.*7 次.*基准 0 ms，候选 1.25 ms/);
  for (const metrics of [{}, { jitter: -1 }, undefined]) {
    const result = await compare(await job({ parts: { 0: part(), 1: { ...part(), metrics } } }));
    assert.equal(result.jitter.candidate, null);
    assert.match(timingNote(result, {}, {}), /候选 数据不足/);
  }
});

test('one measurement has no jitter estimate and resumed work cannot certify identical placement', async (t) => {
  const { compare, job } = await fixture(t, { repeat: 1, steps: 2 });
  const result = await compare(await job({ parts: { 0: part(), 1: { ...part(), retries: 1 } } }));
  assert.equal(result.placement, 'unknown');
  assert.deepEqual(result.jitter, { base: null, candidate: null });
  assert.match(timingNote(result, {}, {}), /无法估计抖动/);
});
