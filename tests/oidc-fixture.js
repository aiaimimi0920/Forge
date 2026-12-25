import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import worker from '../server/index.js';
import { setup } from './database.js';

export const origin = 'https://forge.example.invalid',
  client = 'forge-fixture',
  redirect = origin + '/auth/callback',
  issuer = 'https://auth.aiaimimi.com',
  discovery = issuer + '/.well-known/openid-configuration';
export const metadata = {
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

export async function fixture(t, options = {}) {
  const { sqlite, db, env } = setup(t);
  Object.assign(env, { FORGE_ORIGIN: origin, NACCOUNT_CLIENT_ID: client });
  const now = Math.floor(Date.now() / 1000),
    clock = { ms: now * 1000 + 250 };
  if (!options.liveClock) t.mock.method(Date, 'now', () => clock.ms);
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
