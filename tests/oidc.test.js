import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { resolve } from '../server/auth.js';
import worker from '../server/index.js';
import { setup } from './database.js';
import { checkLogin } from './managed-oidc.js';

const origin = 'https://forge.example.invalid',
  client = 'forge-fixture',
  redirect = origin + '/auth/callback',
  issuer = 'https://auth.aiaimimi.com',
  discovery = issuer + '/.well-known/openid-configuration';
const metadata = {
  issuer,
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  authorization_endpoint: issuer + '/authorize',
  token_endpoint: issuer + '/token',
  jwks_uri: issuer + '/keys',
  userinfo_endpoint: issuer + '/userinfo',
};
const { privateKey, publicKey } = await generateKeyPair('RS256');
const kid = 'fixture',
  jwk = { ...(await exportJWK(publicKey)), kid };
const expiredTx = 'tx=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0';

async function fixture(t, options = {}) {
  const { sqlite, db, env } = setup(t);
  Object.assign(env, { FORGE_ORIGIN: origin, NACCOUNT_CLIENT_ID: client });
  const now = Math.floor(Date.now() / 1000),
    clock = { ms: now * 1000 + 250 };
  t.mock.method(Date, 'now', () => clock.ms);
  const subject = 'subject-A';
  const grants = ['alpha', 'beta'].map((scope) => db.create('identity', scope, { subject, role: 'member' }));
  grants[1].created++;
  await db.save(...grants);
  const claims = { iss: issuer, aud: client, azp: client, sub: subject, iat: now, exp: now + 600 };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    switch (request.url) {
      case discovery:
        return Response.json({ ...metadata, ...options.metadata });
      case metadata.token_endpoint: {
        const id_token = await new SignJWT({ ...claims, ...options.claims })
          .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid, ...options.header })
          .sign(options.key ?? privateKey);
        return Response.json({
          id_token,
          token_type: 'Bearer',
          access_token: 'offline-access',
          ...options.tokens,
        });
      }
      case metadata.jwks_uri:
        return Response.json({ keys: [jwk] });
      case metadata.userinfo_endpoint:
        return Response.json({ sub: subject, ...options.info });
      default:
        throw new Error('Unexpected request in offline OIDC test');
    }
  });
  const get = (path, cookie = '') =>
    worker.fetch(new Request(env.FORGE_ORIGIN + path, { headers: { cookie } }), env);
  async function start() {
    const r = await get('/auth/login');
    assert.equal(r.status, 302);
    const url = new URL(r.headers.get('location'));
    assert.equal(url.origin + url.pathname, metadata.authorization_endpoint);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /^tx=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=300$/);
    const query = Object.fromEntries(url.searchParams);
    const finish = (result = 'code=offline-code', bind = cookie.split(';')[0]) =>
      get('/auth/callback?state=' + query.state + '&' + result, bind);
    return { query, finish };
  }
  return { env, db, sqlite, grants, now, clock, get, start, claims, requests };
}

async function rejected(f, response, reason, status) {
  assert.equal(response.status, 303);
  assert.deepEqual(response.headers.getSetCookie(), [expiredTx]);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const path = response.headers.get('location');
  assert.equal(path, '/auth/failed/' + reason);
  const page = await f.get(path);
  assert.equal(page.status, status);
  const body = await page.text();
  assert.match(body, /登录失败/);
  assert.doesNotMatch(body, /offline-code|offline-access|private-message/);
}

test('early callback failures discard authorization parameters without bypassing throttling', async (t) => {
  const f = await fixture(t);
  const { finish } = await f.start();
  const bad = new Request(redirect + '?code=offline-code', { headers: { Authorization: 'invalid' } });
  await rejected(f, await worker.fetch(bad, f.env), 'service', 503);
  f.sqlite.exec('UPDATE quotas SET used=30');
  await rejected(f, await finish(), 'limited', 429);
  assert.equal((await f.get('/auth/login')).status, 429);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
  assert.equal((await f.get('/auth/failed/unknown')).status, 403);
});

test('public client can be bound once, only by admin bearer at the configured origin', async (t) => {
  const f = await fixture(t);
  delete f.env.NACCOUNT_CLIENT_ID;
  const key = crypto.randomUUID();
  f.env.FORGE_ADMIN_KEY = key;
  const grant = { Authorization: 'Bearer ' + key };
  const post = (path, data, headers = {}, host = origin) =>
    worker.fetch(
      new Request(host + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(data),
      }),
      f.env,
    );
  const data = { clientId: client, callback: redirect };
  const path = '/api/naccount';
  const me = async (host) => (await post('/api/me', {}, {}, host)).json();
  assert.equal((await me()).naccount, false);
  assert.equal((await f.get('/auth/login')).status, 403);
  assert.equal((await post(path, data)).status, 403);
  const login = await post('/auth/session', {}, grant);
  const Cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(path, data, { Cookie })).status, 403);
  assert.equal((await post(path, data, { Cookie, Authorization: '' })).status, 401);
  assert.equal((await post('/auth/session', {}, { Cookie, Authorization: '' })).status, 401);
  assert.equal((await post(path, data, grant, 'https://other.invalid')).status, 403);
  for (const invalid of [{ clientId: 'bad id' }, { callback: redirect + '/' }, { secret: 'forbidden' }])
    assert.equal((await post(path, { ...data, ...invalid }, grant)).status, 422);
  f.env.NACCOUNT_CLIENT_ID = 'already-bound';
  assert.equal((await post(path, data, grant)).status, 409);
  delete f.env.NACCOUNT_CLIENT_ID;
  const results = await Promise.all([post(path, data, grant), post(path, data, grant)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual(await me(), { role: 'guest', naccount: true });
  assert.equal((await me('https://other.invalid')).naccount, false);
  const { query, finish } = await f.start();
  assert.equal(query.client_id, client);
  assert.equal((await finish()).headers.get('location'), '/');
  const events = f.sqlite.prepare("SELECT * FROM audit WHERE operation='naccount'").all();
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'admin');
  assert(!JSON.stringify(events).includes(key));
});

test('OIDC uses a public S256 client, verifies the ID token and userinfo, and consumes state once', async (t) => {
  const f = await fixture(t);
  const { query, finish } = await f.start();
  const results = await Promise.all([finish(), finish()]);
  const success = results.find((r) => r.headers.get('location') === '/');
  const replay = results.find((r) => r !== success);
  assert(success);
  assert.equal(success.status, 303);
  assert.equal(success.headers.get('location'), '/');
  const [session, clear] = success.headers.getSetCookie();
  assert.equal(clear, expiredTx);
  assert.match(session, /^forge=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=28800$/);
  const row = f.sqlite.prepare('SELECT identity,expires FROM sessions').get();
  assert.equal(row.identity, f.grants[0].id);
  assert.equal(row.expires, f.clock.ms + 28800000);
  await rejected(f, replay, 'transaction', 400);
  assert.deepEqual(
    f.requests.map((r) => r.url),
    [discovery, discovery, metadata.token_endpoint, metadata.jwks_uri, metadata.userinfo_endpoint],
  );
  const [, , token, jwks, info] = f.requests;
  assert.equal(token.method, 'POST');
  assert.equal(token.redirect, 'error');
  assert.equal(token.headers.has('authorization'), false);
  assert.match(token.headers.get('content-type'), /^application\/x-www-form-urlencoded/);
  const { code_verifier, ...form } = Object.fromEntries(new URLSearchParams(await token.text()));
  assert.deepEqual(form, {
    client_id: client,
    redirect_uri: redirect,
    grant_type: 'authorization_code',
    code: 'offline-code',
  });
  assert.match(code_verifier, /^[a-zA-Z0-9._~-]{43,128}$/);
  assert.match(query.state, /^[a-f0-9]{64}$/);
  assert.deepEqual(query, {
    client_id: client,
    redirect_uri: redirect,
    state: query.state,
    scope: 'openid profile',
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  });
  assert.equal(jwks.redirect, 'manual');
  assert.equal(info.redirect, 'error');
  assert.equal(info.headers.get('authorization'), 'Bearer offline-access');
});

test('OIDC discovery requires issuer endpoints, public token authentication and S256', async (t) => {
  const options = {};
  const f = await fixture(t, options);
  for (const metadata of [
    { issuer: issuer + '/' },
    { jwks_uri: issuer + '.invalid/keys' },
    { token_endpoint_auth_methods_supported: ['client_secret_basic'] },
    { code_challenge_methods_supported: ['plain'] },
    { code_challenge_methods_supported: 'S256' },
  ]) {
    options.metadata = metadata;
    assert.equal((await f.get('/auth/login')).status, 503);
  }
  assert.equal(f.sqlite.prepare('SELECT * FROM transactions').get(), undefined);
});

test('OIDC rechecks discovery before sending a code and does not retry failed callbacks', async (t) => {
  const options = {};
  const f = await fixture(t, options);
  const log = t.mock.method(console, 'error', () => {});
  const { finish } = await f.start();
  options.metadata = { token_endpoint: 'https://untrusted.example.invalid/token' };
  await rejected(f, await finish(), 'service', 503);
  options.metadata = metadata;
  await rejected(f, await finish(), 'transaction', 400);
  assert.deepEqual(
    f.requests.map((r) => r.url),
    [discovery, discovery],
  );
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map((c) => c.arguments)), /offline-code|state=|tx=/);
});

test('OIDC rejects mismatched browser, expiry and changed registration without exchanging a code', async (t) => {
  const f = await fixture(t);
  const { finish } = await f.start();
  await rejected(f, await finish('error=access_denied', 'tx=other'), 'transaction', 400);
  await rejected(f, await f.get('/auth/callback?code=offline-code'), 'transaction', 400);
  await rejected(f, await finish('state=again&code=offline-code'), 'transaction', 400);
  f.clock.ms += 300000;
  await rejected(f, await finish(), 'transaction', 400);
  const a = await f.start();
  f.env.NACCOUNT_CLIENT_ID = 'other-client';
  await rejected(f, await a.finish(), 'transaction', 400);
  f.env.NACCOUNT_CLIENT_ID = client;
  await rejected(f, await a.finish(), 'transaction', 400);
  const b = await f.start();
  f.env.FORGE_ORIGIN = 'https://other.example.invalid';
  await rejected(f, await b.finish(), 'transaction', 400);
  assert.deepEqual(
    f.requests.map((r) => r.url),
    [discovery, discovery, discovery],
  );
});

test('OIDC malformed and denied responses consume valid transactions without reflecting sensitive parameters', async (t) => {
  const f = await fixture(t);
  for (const result of [
    'code=offline-code&code=second',
    'code=offline-code&error=unexpected',
    'error=a&error=b',
    'code=',
  ]) {
    const { finish } = await f.start();
    await rejected(f, await finish(result), 'transaction', 400);
    await rejected(f, await finish(), 'transaction', 400);
  }
  const { finish } = await f.start();
  await rejected(f, await finish('error=access_denied&error_description=private-message'), 'denied', 403);
  await rejected(f, await finish(), 'transaction', 400);
  assert(f.requests.every((r) => r.url === discovery));
  assert.equal(f.sqlite.prepare('SELECT * FROM sessions').get(), undefined);
});

test('OIDC rejects invalid signatures, claims and identity mismatches', async (t) => {
  const now = Math.floor(Date.now() / 1000);
  for (const [name, options] of Object.entries({
    signature: { key: (await generateKeyPair('RS256')).privateKey },
    kid: { header: { kid: 'unknown' } },
    issuer: { claims: { iss: issuer + '/' } },
    audience: { claims: { aud: 'another' } },
    multipleAudiences: { claims: { aud: [client, 'another'], azp: undefined } },
    azp: { claims: { azp: 'another' } },
    iat: { claims: { iat: now - 301 } },
    exp: { claims: { exp: now - 1 } },
    subject: { claims: { sub: '' } },
    amr: { claims: { amr: 'api_key' } },
    apiOnly: { claims: { tokenType: 'api_key_access' } },
    bearer: { tokens: { token_type: 'invalid' } },
    userinfo: { info: { sub: 'other-subject' } },
  })) {
    await t.test(name, async (t) => {
      const f = await fixture(t, options);
      const { finish } = await f.start();
      await rejected(f, await finish(), 'identity', 401);
      assert.equal(
        f.requests.some((r) => r.url === metadata.userinfo_endpoint),
        name === 'userinfo',
      );
      assert.equal(f.sqlite.prepare('SELECT * FROM sessions').get(), undefined);
    });
  }
});

test('managed login probe stays anonymous and never contacts the authorization endpoint', async (t) => {
  const sha = 'b'.repeat(40);
  const f = await fixture(t, { metadata: { authorization_endpoint: issuer + '/oauth2/v1/authorize' } });
  Object.assign(f.env, { FORGE_ORIGIN: 'https://forge.aiaimimi.com', FORGE_REVISION: sha });
  const request = async (url, init) => {
    assert.equal(new URL(url).origin, f.env.FORGE_ORIGIN);
    assert.equal(init.redirect, 'manual');
    if (new URL(url).pathname === '/health')
      return Response.json(
        { service: 'forge', ready: true, revision: sha, schema: 1 },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    return worker.fetch(new Request(url, init), f.env);
  };
  delete f.env.NACCOUNT_CLIENT_ID;
  await checkLogin(sha, '--unbound', request);
  f.env.NACCOUNT_CLIENT_ID = client;
  await assert.rejects(checkLogin('a'.repeat(40), client, request), /deployment/);
  await checkLogin(sha, client, request);
  assert.deepEqual(
    f.requests.map((r) => r.url),
    [discovery],
  );
  assert.equal(f.sqlite.prepare('SELECT * FROM sessions').get(), undefined);
  assert.equal(f.sqlite.prepare('SELECT * FROM transactions').get(), undefined);
  await assert.rejects(checkLogin(sha, 'wrong-client', request), /login/);
});

test('production aliases cannot serve assets, login, health or authenticated APIs', async (t) => {
  const f = await fixture(t);
  f.env.FORGE_REVISION = 'a'.repeat(40);
  for (const path of ['/', '/health', '/api/me', '/auth/login', '/auth/callback?code=secret']) {
    const r = await worker.fetch(new Request('https://obsolete.example.invalid' + path), f.env);
    assert.equal(r.status, 421);
    assert.equal(r.headers.get('location'), null);
    assert.equal(r.headers.get('set-cookie'), null);
  }
  assert.equal(f.requests.length, 0);
});

test('OIDC requires an active grant for the verified subject', async (t) => {
  const f = await fixture(t, { claims: { sub: 'unknown' }, info: { sub: 'unknown' } });
  const { finish } = await f.start();
  await rejected(f, await finish(), 'access', 403);
  assert.equal(f.sqlite.prepare('SELECT * FROM sessions').get(), undefined);
});

test('OIDC viewer stays in one private project and loses access on logout and revocation', async (t) => {
  const subject = 'isolated-viewer';
  const f = await fixture(t, { claims: { sub: subject }, info: { sub: subject } });
  const project = f.db.create('project', 'root', { name: 'allowed', public: false });
  const other = f.db.create('project', 'root', { name: 'restricted', public: false });
  await f.db.save(project, other);
  f.env.FORGE_ADMIN_KEY = crypto.randomUUID();
  const admin = { Authorization: 'Bearer ' + f.env.FORGE_ADMIN_KEY };
  const post = (path, headers, body = {}) =>
    worker.fetch(
      new Request(origin + path, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      f.env,
    );
  const login = async () => {
    const r = await (await f.start()).finish();
    assert.equal(r.headers.get('location'), '/');
    return { Cookie: r.headers.getSetCookie()[0].split(';')[0] };
  };
  const scope = { project: project.id };
  const grant = await (
    await post('/api/access', admin, { ...scope, name: 'viewer', subject, role: 'viewer' })
  ).json();
  assert.equal(grant.canRotate, false);
  assert(!('subject' in grant || 'token' in grant));
  const viewer = await login();
  const me = await (await post('/api/me', viewer)).json();
  assert.equal(me.id, grant.id);
  assert.equal(me.role, 'viewer');
  assert.deepEqual(await (await post('/api/projects', viewer)).json(), [project]);
  assert.equal((await post('/api/workspace', viewer, scope)).status, 200);
  assert.equal((await post('/api/workspace', viewer, { project: other.id })).status, 403);
  assert.equal((await post('/api/audit', viewer, scope)).status, 403);
  assert.equal((await post('/api/revoke', viewer, { id: grant.id })).status, 403);
  const logout = await post('/auth/logout', viewer);
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /^forge=; .*Max-Age=0$/);
  assert.equal((await post('/api/workspace', viewer, scope)).status, 403);
  const renewed = await login();
  assert.equal((await post('/api/workspace', renewed, scope)).status, 200);
  assert.equal((await post('/api/revoke', admin, { id: grant.id })).status, 200);
  assert.equal((await (await post('/api/me', renewed)).json()).role, 'guest');
  assert.equal((await post('/api/workspace', renewed, scope)).status, 403);
  await rejected(f, await (await f.start()).finish(), 'access', 403);
  assert.equal(f.sqlite.prepare('SELECT * FROM sessions').get(), undefined);
});

for (const [marker, ttl] of [
  [{ amr: ['api_key'] }, 73],
  [{ tokenType: 'api_key' }, 290],
]) {
  test(`OIDC ${Object.keys(marker)[0]} caps the cookie and session through membership switches`, async (t) => {
    const f = await fixture(t);
    Object.assign(f.claims, marker, { iat: f.now - 10, exp: f.now + (marker.amr ? 73 : 600) });
    const { finish } = await f.start();
    const r = await finish();
    const cookie = r.headers.getSetCookie()[0];
    assert.match(cookie, new RegExp('^forge=.*Max-Age=' + (ttl - 1) + '$'));
    const expires = (f.now + ttl) * 1000;
    const deadline = () => f.sqlite.prepare('SELECT expires FROM sessions').get().expires;
    assert.equal(deadline(), expires);
    f.clock.ms += 10000;
    const request = new Request(origin + '/auth/switch/' + f.grants[1].id, {
      method: 'POST',
      headers: { origin, cookie: cookie.split(';')[0] },
    });
    const changed = await worker.fetch(request, f.env);
    assert.equal(changed.status, 204);
    assert.equal(deadline(), expires);
    const rotated = changed.headers.get('set-cookie');
    assert.match(rotated, new RegExp('^forge=.*Max-Age=' + (ttl - 11) + '$'));
    const current = new Request(origin, { headers: { cookie: rotated.split(';')[0] } });
    assert.equal((await resolve(current, f.env, f.db)).id, f.grants[1].id);
    f.clock.ms = expires;
    assert.equal((await resolve(current, f.env, f.db)).role, 'guest');
  });
}
