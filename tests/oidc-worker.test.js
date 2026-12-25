import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

// Node accepts redirect:error even when the deployed workerd configuration does not.
test('workerd starts Forge login and refuses a redirect from discovery', async () => {
  const settings = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
  assert.ok(settings.compatibility_flags.includes('global_fetch_strictly_public'));
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `import { auth } from './server/auth.js';
        export default { async fetch(req) {
          const env = { FORGE_ORIGIN: new URL(req.url).origin, NACCOUNT_CLIENT_ID: 'fixture' };
          const db = { sql: () => ({ run: async () => {} }) };
          try { return await auth(req, env, db, {}); }
          catch { return new Response(null, { status: 503 }); }
        } };`,
    },
    bundle: true,
    format: 'esm',
    write: false,
  });
  const issuer = 'https://auth.aiaimimi.com';
  const requests = [];
  const handler = (request) => {
    requests.push(request.url);
    if (requests.length > 1) return Response.redirect('https://other.invalid/discovery');
    return Response.json({
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      userinfo_endpoint: issuer + '/userinfo',
      jwks_uri: issuer + '/keys',
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
    });
  };
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'forge-oidc-test',
          compatibilityDate: settings.compatibility_date,
          compatibilityFlags: settings.compatibility_flags,
          manifest: {
            modulesRoot: process.cwd(),
            mainModule: 'test.mjs',
            modules: { 'test.mjs': { type: 'esm', contents: outputFiles[0].text } },
          },
        },
        dev: { outboundService: { type: 'fetcher', handler } },
      },
    ],
  });
  try {
    const login = () => mf.dispatchFetch('https://forge.example.invalid/auth/login', { redirect: 'manual' });
    const start = await login();
    assert.equal(start.status, 302);
    const url = new URL(start.headers.get('location'));
    assert.equal(url.origin + url.pathname, issuer + '/authorize');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://forge.example.invalid/auth/callback');
    assert.equal((await login()).status, 503);
    assert.deepEqual(requests, Array(2).fill(issuer + '/.well-known/openid-configuration'));
  } finally {
    await mf.dispose();
  }
});
