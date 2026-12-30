import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './database.js';
import { digest } from '../server/db.js';
import { auth, resolve, memberships } from '../server/auth.js';
import { throttle, operations } from '../server/operations.js';
import { problem, contest } from '../server/schema.js';
import worker from '../server/index.js';
import { validCalibration, matchingProfile } from '../server/evaluation.js';
test('pin baseline to image, freshness, variation and drift limits', () => {
  const baseline = {
    workload: 'sum_squares_v2',
    environment: 'a',
    measuredAt: Date.now(),
    medianMs: 100,
    madMs: 4,
  };
  assert(validCalibration(baseline));
  for (const change of [
    { environment: 'b' },
    { workload: 'sum_squares_v1' },
    { measuredAt: Date.now() - 86500000 },
    { madMs: 16 },
    { medianMs: 126 },
  ])
    assert(!validCalibration({ ...baseline, ...change }, baseline));
  assert(
    !matchingProfile(
      { profile: 'standard', baseline },
      { environment: 'b', profiles: ['standard'], dependencies: {} },
    ),
  );
});
const origin = 'https://example.invalid';
const session = (path, cookie, headers = {}) =>
  new Request(origin + path, {
    method: 'POST',
    headers: { Origin: origin, Cookie: 'forge=' + cookie, ...headers },
  });
test('OIDC subject switches once, denies foreign and revoked grants and cross-origin requests', async (t) => {
  const { sqlite, env, db } = setup(t);
  Object.assign(env, { FORGE_ORIGIN: origin, NACCOUNT_CLIENT_ID: 'fixture' });
  const grant = (scope, subject) => db.create('identity', scope, { subject, role: 'member' });
  const a = grant('alpha', 's'),
    b = grant('beta', 's'),
    c = grant('gamma', 'other');
  await db.save(a, b, c);
  await assert.rejects(db.save(grant('alpha', 's')), { status: 409 });
  assert.equal((await memberships(db, 's')).length, 2);
  const expires = Date.now() + 600000;
  sqlite
    .prepare('INSERT INTO sessions VALUES(?,?,?)')
    .run(await digest('initial'), a.id + ':oidc:fixture', expires);
  const change = (id, headers) => auth(session('/auth/switch/' + id, 'initial', headers), env, db, a);
  await assert.rejects(change(c.id), { status: 403 });
  await assert.rejects(change(b.id, { Origin: 'https://different.invalid' }), { status: 403 });
  const r = await change(b.id);
  const token = r.headers.get('set-cookie').split(';')[0].slice(6);
  assert.equal((await resolve(session('/', 'initial'), env, db)).role, 'guest');
  assert.equal((await resolve(session('/', token), env, db)).id, b.id);
  assert.equal(sqlite.prepare('SELECT expires FROM sessions').get().expires, expires);
  await assert.rejects(change(b.id), { status: 409 });
  b.revoked = true;
  await db.save(b);
  assert.equal((await resolve(session('/', token), env, db)).role, 'guest');
  assert.equal((await memberships(db, 's')).length, 1);
});
test('rotation invalidates bearer and sessions, logs only committed operations', async (t) => {
  const { sqlite, env, db } = setup(t),
    u = { role: 'admin', id: 'admin' };
  const prior = 'A'.repeat(64),
    project = crypto.randomUUID();
  const row = db.create('identity', project, { role: 'member', digest: await digest(prior) });
  await db.save(row);
  const request = (token) => session('/api/me', '', { Authorization: 'Bearer ' + token });
  sqlite
    .prepare('INSERT INTO sessions VALUES(?,?,?)')
    .run(await digest('old'), row.id + ':' + row.digest, Date.now() + 300000);
  db.audit(u, 'rotate');
  const args = { id: row.id, rev: 1 };
  const { token } = await operations(db, u, 'rotate', args);
  await assert.rejects(operations(db, u, 'rotate', args), { status: 409 });
  await assert.rejects(resolve(request(prior), env, db), { status: 401 });
  assert.equal((await resolve(request(token), env, db)).id, row.id);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  const audit = await operations(db, u, 'audit', { project });
  assert.equal(audit.events.length, 1);
  assert(!JSON.stringify(audit).includes(token));
  await assert.rejects(operations(db, row, 'audit', { project }), { status: 403 });
});
test('legacy admin and project key sessions cannot sign in; API credentials still work', async (t) => {
  const { sqlite, env, db } = setup(t);
  Object.assign(env, { FORGE_ORIGIN: origin, NACCOUNT_CLIENT_ID: 'fixture' });
  env.FORGE_ADMIN_KEY = crypto.randomUUID();
  const key = crypto.randomUUID();
  const row = db.create('identity', crypto.randomUUID(), { role: 'member', digest: await digest(key) });
  await db.save(row);
  for (const value of [env.FORGE_ADMIN_KEY, key]) {
    const headers = { Authorization: 'Bearer ' + value };
    const response = await worker.fetch(session('/auth/session', '', headers), env);
    assert.equal(response.status, 404);
    assert.equal(response.headers.has('set-cookie'), false);
    assert.notEqual((await resolve(session('/api/me', '', headers), env, db)).role, 'guest');
  }
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  for (const legacy of [
    'admin',
    'admin:' + (await digest(env.FORGE_ADMIN_KEY)),
    row.id,
    row.id + ':' + row.digest,
    row.id + ':oidc:fixture',
  ]) {
    const cookie = crypto.randomUUID();
    sqlite
      .prepare('INSERT INTO sessions VALUES(?,?,?)')
      .run(await digest(cookie), legacy, Date.now() + 300000);
    assert.equal((await resolve(session('/api/me', cookie), env, db)).role, 'guest');
  }
});
test('auth quotas reject excess requests and do not persist credentials', async (t) => {
  const { db, sqlite } = setup(t);
  t.mock.method(Date, 'now', () => 120000);
  const req = session('/auth/login', 'private-session');
  for (let i = 0; i < 30; i++) await throttle(db, req, '/auth/login');
  await assert.rejects(throttle(db, req, '/auth/login'), { status: 429 });
  assert(!JSON.stringify(sqlite.prepare('SELECT * FROM quotas').all()).includes('private-session'));
});
test('a cookie read charges one quota, denies excess before business reads and rechecks expiry', async (t) => {
  const { sqlite, env, db } = setup(t);
  Object.assign(env, { FORGE_ORIGIN: origin, NACCOUNT_CLIENT_ID: 'fixture' });
  let now = 120000;
  t.mock.method(Date, 'now', () => now);
  const grant = db.create('identity', crypto.randomUUID(), { role: 'viewer', subject: 'viewer' });
  await db.save(grant);
  const value = crypto.randomUUID();
  sqlite
    .prepare('INSERT INTO sessions VALUES(?,?,?)')
    .run(await digest(value), grant.id + ':oidc:fixture', now + 60000);
  const read = (op, headers = {}) =>
    worker.fetch(
      new Request(origin + '/api/' + op, {
        method: 'POST',
        body: '{}',
        headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: 'forge=' + value, ...headers },
      }),
      env,
    );
  const batch = t.mock.method(env.DB, 'batch');
  assert.equal((await (await read('me')).json()).id, grant.id);
  assert.equal(batch.mock.callCount(), 1);
  assert.equal(batch.mock.calls[0].arguments[0].length, 2);
  const used = () => sqlite.prepare('SELECT used FROM quotas WHERE window=2').get().used;
  assert.equal(used(), 1);
  sqlite.exec('UPDATE quotas SET used=599');
  assert.equal((await (await read('me')).json()).role, 'viewer');
  const prepare = t.mock.method(env.DB, 'prepare');
  const denied = await read('projects');
  assert.equal(denied.status, 429);
  assert(!JSON.stringify(await denied.json()).includes(grant.id));
  assert.equal(prepare.mock.callCount(), 2);
  assert.equal(used(), 600);
  assert.equal((await read('me', { Authorization: 'Bearer invalid' })).status, 401);
  now += 60000;
  assert.equal((await (await read('me')).json()).role, 'guest');
});
test('deployed health requires a usable secret without disclosing it', async () => {
  const env = {
    FORGE_REVISION: '1'.repeat(40),
    DB: { prepare: () => ({ all: () => ({ success: true }) }) },
    STORE: { head: async () => null },
  };
  const health = () => worker.fetch(new Request(origin + '/health'), env);
  for (const key of [undefined, 'x'.repeat(31), 'x'.repeat(257), ' '.repeat(32)]) {
    env.FORGE_ADMIN_KEY = key;
    assert.equal((await health()).status, 503);
  }
  env.FORGE_ADMIN_KEY = crypto.randomUUID();
  assert.deepEqual(await (await health()).json(), {
    service: 'forge',
    schema: 1,
    revision: env.FORGE_REVISION,
    ready: true,
  });
});
test('preview rejects all business routes before DB/auth and skips scheduled writes', async () => {
  const env = { FORGE_PREVIEW: 'fixture' };
  for (const path of ['/', '/auth/login', '/api/claim', '/api/projects'])
    assert.equal((await worker.fetch(session(path, ''), env)).status, 403);
  await worker.scheduled(null, env);
});
test('reject invalid season intervals and incompatible segmented protocols', () => {
  const a = { title: 'a', version: crypto.randomUUID(), start: 10, end: 20, rounds: 2 };
  assert(!contest.safeParse(a).success);
  assert(!contest.safeParse({ ...a, mode: 'season', start: 0 }).success);
  assert(contest.safeParse({ ...a, mode: 'season' }).success);
  const p = {
    code: 'x',
    title: 't',
    statement: 's',
    type: 'standard',
    steps: 2,
    cases: [{ tier: 'official', input: '', expected: '' }],
  };
  assert(problem.safeParse(p).success);
  for (const change of [
    { repeat: 2 },
    { type: 'interactive', checker: 'x' },
    { steps: 129 },
    { interface: 'library' },
  ])
    assert(!problem.safeParse({ ...p, ...change }).success);
});
