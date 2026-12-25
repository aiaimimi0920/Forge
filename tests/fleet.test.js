import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { arenaApi } from '../server/arena.js';
import { dispatch, fleet } from '../server/fleet.js';
import { runner } from '../server/scheduler.js';

const admin = { role: 'admin', id: 'admin' };
const hello = { environment: 'fixture', profiles: ['standard'], segmented: true };
async function fixture(t) {
  const { db } = setup(t);
  const [home, peer, other, open] = [false, false, false, true].map((p) =>
    db.create('project', 'root', { public: p, language: 'python' }),
  );
  const node = db.create('identity', home.id, {
    role: 'runner',
    location: 'local',
    trusted: true,
    languages: ['python'],
    profiles: ['standard'],
    types: ['standard'],
    memoryMB: 512,
    digest: 'private-test',
  });
  await db.save(home, peer, other, open, node);
  const blobs = new Map();
  db.put = async (obj) => {
    const key = crypto.randomUUID();
    blobs.set(key, structuredClone(obj));
    return key;
  };
  db.read = async (id) => structuredClone(blobs.get(id));
  const add = async (project, policy = 'local') => {
    const d = await arenaApi(db, admin, 'draft', {
      project: project.id,
      problem: {
        title: 'fixture',
        code: 'Test',
        statement: 'square',
        type: 'standard',
        policy,
        ...(policy === 'dedicated' ? { node: node.id } : {}),
        cases: [{ tier: 'official', input: '3', expected: '9' }],
      },
    });
    const v = await arenaApi(db, admin, 'publish', { id: d.id, rev: d.rev });
    const a = await arenaApi(db, admin, 'arena', { version: v.id, title: 'fixture' });
    return arenaApi(db, admin, 'submit', {
      arena: a.id,
      language: 'python',
      files: { 'main.py': 'print(9)' },
    });
  };
  const call = async (op = 'claim', input = hello) =>
    runner(db, await db.get('identity', node.id), op, input);
  const config = { id: node.id, project: home.id, paused: false, revision: 0, sharedProjects: [peer.id] };
  return { db, node, config, home, peer, other, open, add, call };
}

test('only administrators explicitly share trusted local runners between private projects', async (t) => {
  const { db, config, home, peer, open, node } = await fixture(t);
  for (const role of ['runner', 'author', 'viewer'])
    await assert.rejects(dispatch(db, { role }, config), { status: 403 });
  for (const sharedProjects of [[open.id], [home.id], [peer.id, peer.id]])
    await assert.rejects(dispatch(db, admin, { ...config, sharedProjects }), { status: 422 });
  await assert.rejects(dispatch(db, admin, { ...config, project: peer.id }), { status: 403 });
  for (const change of [{ location: 'cloud' }, { trusted: false }, { revoked: true }, { role: 'member' }]) {
    const bad = db.create('identity', home.id, {
      role: 'runner',
      location: 'local',
      trusted: true,
      ...change,
    });
    await db.save(bad);
    await assert.rejects(dispatch(db, admin, { ...config, id: bad.id }), { status: 403 });
  }
  assert.deepEqual(await fleet(db, peer.id), []);
  await dispatch(db, admin, config);
  await assert.rejects(dispatch(db, admin, config), { status: 409 });
  const ordinary = await arenaApi(db, admin, 'workspace', { project: peer.id });
  assert(!('runners' in ordinary));
  const ws = await arenaApi(db, admin, 'workspace', { project: peer.id, includeRunners: true });
  assert.equal(ws.runners[0].id, node.id);
  assert.equal(ws.runners[0].status, 'offline');
  assert.equal(ws.people.length, 0);
  assert(!JSON.stringify(ws).includes('private-test'));
  const member = await arenaApi(db, { role: 'member', id: 'm', scope: peer.id }, 'workspace', {
    project: peer.id,
    includeRunners: true,
  });
  assert(!('runners' in member));
});

test('one slot across projects; drain allows renew and result, never a second claim', async (t) => {
  const { db, config, call, home, peer, other, add, node } = await fixture(t);
  await add(other);
  await assert.rejects(add(peer, 'dedicated'), { status: 422 });
  const shared = await add(peer);
  assert.equal(await call(), null);
  await dispatch(db, admin, config);
  const task = await call();
  assert.equal(task.job, shared.id);
  const lease = { job: task.job, index: task.index, token: task.token };
  const own = await add(home);
  assert.equal(await call(), null);
  for (const project of [home, peer]) assert.equal((await fleet(db, project.id))[0].status, 'busy');
  await dispatch(db, admin, { ...config, paused: true, revision: 1 });
  await assert.rejects(dispatch(db, admin, { ...config, sharedProjects: [], revision: 2 }), { status: 409 });
  await call('heartbeat', lease);
  await call('result', {
    ...lease,
    report: { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 },
  });
  assert.equal((await db.get('job', task.job)).parts[0].runner, node.id);
  assert.equal((await fleet(db, peer.id))[0].status, 'paused');
  assert.equal(await call(), null);
  const stale = await db.get('identity', node.id);
  await dispatch(db, admin, { ...config, sharedProjects: [], revision: 2 });
  assert.deepEqual(await fleet(db, peer.id), []);
  await assert.rejects(db.save(stale), { status: 409 });
  assert.equal((await call()).job, own.id);
});

test('withdrawal fences an in-flight cross-project claim and prevents later access', async (t) => {
  const { db, config, call, peer, add, node } = await fixture(t);
  await dispatch(db, admin, config);
  const j = await add(peer, 'dedicated');
  const stale = await db.get('identity', node.id);
  await dispatch(db, admin, { ...config, sharedProjects: [], revision: 1 });
  await assert.rejects(runner(db, stale, 'claim', hello), { status: 409 });
  assert.equal((await db.get('job', j.id)).state, 'queued');
  assert.equal(await call(), null);
});
