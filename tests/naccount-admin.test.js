import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../server/index.js';
import { fixture, origin, client } from './oidc-fixture.js';

async function site(t) {
  const f = await fixture(t);
  const key = crypto.randomUUID();
  f.env.FORGE_ADMIN_KEY = key;
  const bearer = { Authorization: 'Bearer ' + key };
  const post = (path, headers, body = {}, base = origin) =>
    worker.fetch(
      new Request(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base, ...headers },
        body: JSON.stringify(body),
      }),
      f.env,
    );
  const configure = (data, headers = bearer, base) => post('/api/naccountadmin', headers, data, base);
  const login = async () => {
    const res = await (await f.start()).finish();
    assert.equal(res.headers.get('location'), '/');
    return { Cookie: res.headers.getSetCookie()[0].split(';')[0] };
  };
  const me = async (headers) => (await post('/api/me', headers)).json();
  return { ...f, bearer, configure, login, me, post };
}

test('administrator is explicitly provisioned, scoped to a client, revocable and never inherits a stale session', async (t) => {
  const f = await site(t);
  const first = { rev: 0, subject: f.claims.sub };
  assert.deepEqual(await (await f.configure({})).json(), { rev: 0, bound: false, active: false });
  const member = await f.login();
  assert.equal((await f.configure(first, {})).status, 403);
  assert.equal((await f.configure(first, member)).status, 403);
  assert.equal((await f.configure(first, f.bearer, 'https://other.invalid')).status, 403);
  for (const invalid of [
    { subject: '' },
    { subject: ' bad' },
    { rev: -1 },
    { role: 'admin' },
    { subject: undefined },
  ])
    assert.equal((await f.configure({ ...first, ...invalid })).status, 422);
  const results = await Promise.all([f.configure(first), f.configure(first)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(await results.find((r) => r.ok).json(), { rev: 1, bound: true, active: true });
  assert.equal((await f.me(member)).role, 'member');
  const admin = await f.login();
  assert.deepEqual(await f.me(admin), { id: 'admin', name: '管理员', role: 'admin', naccount: true });
  assert.equal(
    (await f.post('/api/project', admin, { name: 'admin owned', language: 'python' })).status,
    200,
  );
  assert.equal((await f.post('/auth/switch/' + f.grants[1].id, admin)).status, 403);
  assert.equal((await f.configure({ rev: 1, subject: null }, admin)).status, 403);
  assert.equal((await f.post('/api/naccount', admin)).status, 403);
  assert.equal((await f.configure({ rev: 1, subject: 'different' })).status, 409);
  f.env.NACCOUNT_CLIENT_ID = 'other';
  assert.equal((await f.me(admin)).role, 'guest');
  f.env.NACCOUNT_CLIENT_ID = client;
  assert.equal((await f.configure({ rev: 1, subject: null })).status, 200);
  assert.equal((await f.me(admin)).role, 'guest');
  assert.equal((await f.configure({ rev: 2, subject: 'subject-a' })).status, 200);
  assert.equal((await f.me(admin)).role, 'guest');
  assert.equal((await f.me(await f.login())).role, 'member');
  const events = f.sqlite.prepare("SELECT * FROM audit WHERE operation='naccountadmin'").all();
  assert.equal(events.length, 3);
  assert(!JSON.stringify(events).includes(first.subject));
});

test('admin needs no project but short-lived NAccount API key logins cannot elevate', async (t) => {
  const f = await site(t);
  f.sqlite.exec("UPDATE records SET data=json_set(data,'$.revoked',1) WHERE kind='identity'");
  const input = { rev: 0, subject: f.claims.sub };
  delete f.env.NACCOUNT_CLIENT_ID;
  assert.equal((await f.configure(input)).status, 409);
  f.env.NACCOUNT_CLIENT_ID = client;
  assert.equal((await f.configure(input)).status, 200);
  const admin = await f.login();
  assert.equal((await f.me(admin)).role, 'admin');
  assert.deepEqual(await (await f.post('/api/projects', admin)).json(), []);
  assert.equal((await f.post('/auth/logout', admin)).status, 204);
  assert.equal((await f.me(admin)).role, 'guest');
  for (const marker of [{ amr: ['api_key'] }, { tokenType: 'api_key' }]) {
    delete f.claims.amr;
    Object.assign(f.claims, marker);
    assert.equal((await (await f.start()).finish()).headers.get('location'), '/auth/failed/access');
  }
});
