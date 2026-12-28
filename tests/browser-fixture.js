import assert from 'node:assert/strict';
import { getPlatformProxy } from 'wrangler';
import worker from '../server/index.js';
import { fixture, origin, client, redirect, metadata } from './oidc-fixture.js';

// Import only the local e2e demo, never a login, a deployment binding or a key.
// All browser operations (including administrator provisioning) use memory only.
async function demoRows() {
  const proxy = await getPlatformProxy({ remoteBindings: false, envFiles: [] });
  try {
    const { DB } = proxy.env;
    const project = await DB.prepare(
      `SELECT id FROM records p WHERE kind='project'
      AND json_extract(data,'$.name') LIKE '实验场 · %' AND json_extract(data,'$.public')=0
      AND (SELECT count(*) FROM records WHERE kind='version' AND scope=p.id)=8
      ORDER BY created DESC LIMIT 1`,
    ).first();
    assert(project, 'Run npm run e2e first');
    const rows = await DB.prepare(
      `SELECT id,scope,kind,rev,created,json_remove(data,'$.digest','$.subject','$.leases') AS data
      FROM records WHERE id=? OR (scope=? AND kind IN ('version','arena','job','draft','package'))
      OR (scope=? AND kind='identity' AND json_extract(data,'$.role')='runner' AND json_extract(data,'$.revoked')=1)`,
    )
      .bind(project.id, project.id, project.id)
      .all();
    const audit = await DB.prepare('SELECT * FROM audit WHERE scope=? ORDER BY seq').bind(project.id).all();
    return { rows: rows.results, audit: audit.results };
  } finally {
    await proxy.dispose();
  }
}

export async function prepareBrowser(t, context) {
  const { rows, audit } = await demoRows();
  const { env, sqlite, db, claims } = await fixture(t, { liveClock: true });
  const insert = sqlite.prepare('INSERT INTO records(id,scope,kind,rev,created,data) VALUES(?,?,?,?,?,?)');
  for (const r of rows) insert.run(r.id, r.scope, r.kind, r.rev, r.created, r.data);
  const event = sqlite.prepare('INSERT INTO audit(at,actor,operation,target,scope) VALUES(?,?,?,?,?)');
  for (const r of audit) event.run(r.at, r.actor, r.operation, r.target, r.scope);
  await db.save(db.create('project', 'root', { name: 'Other', public: false, language: 'python' }));
  await db.save(
    db.create('identity', rows.find((r) => r.kind === 'project').id, {
      name: 'Fixture runner',
      seen: Date.now(),
      inventory: { recovering: true, pressure: 'io', startup: { count: 3, averageMs: 4300, delayed: true } },
      role: 'runner',
      location: 'local',
      trusted: true,
      languages: ['python'],
      memoryMB: 512,
    }),
    db.create('identity', rows.find((r) => r.kind === 'project').id, {
      name: 'Offline runner',
      role: 'runner',
      location: 'cloud',
      trusted: true,
      languages: ['python'],
      memoryMB: 512,
    }),
  );
  await routeBrowser(t, context, env, claims);
  delete env.NACCOUNT_CLIENT_ID;
  return () => {
    env.NACCOUNT_CLIENT_ID = client;
  };
}

export async function routeBrowser(t, context, env, claims) {
  env.FORGE_ADMIN_KEY = crypto.randomUUID();
  const provision = await worker.fetch(
    new Request(origin + '/api/naccountadmin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.FORGE_ADMIN_KEY },
      body: JSON.stringify({ rev: 0, subject: claims.sub }),
    }),
    env,
  );
  assert.equal(provision.status, 200);
  const errors = [];
  await context.route('**/*', async (route, request) => {
    try {
      const url = new URL(request.url());
      assert.equal(url.origin, origin);
      const path = url.pathname;
      if (path === '/' || /^\/[a-z-]+\.(css|js|svg)$/.test(path))
        return await route.fulfill({ path: 'web' + (path === '/' ? '/index.html' : path) });
      const headers = await request.allHeaders();
      assert(!headers.authorization && path !== '/auth/session');
      const response = await worker.fetch(
        new Request(url, { method: request.method(), headers, body: request.postData() }),
        env,
      );
      const out = Object.fromEntries(response.headers);
      if (out['set-cookie']) out['set-cookie'] = response.headers.getSetCookie().join('\n');
      if (response.status === 302 || response.status === 303) {
        // Never let Chromium follow a real issuer redirect. Present the validated
        // continuation as a local link so the browser manages both HttpOnly cookies.
        let next = out.location;
        if (path === '/auth/login') {
          const target = new URL(next),
            q = target.searchParams;
          assert.equal(target.origin + target.pathname, metadata.authorization_endpoint);
          assert.equal(q.get('client_id'), client);
          assert.equal(q.get('redirect_uri'), redirect);
          assert.equal(q.get('code_challenge_method'), 'S256');
          assert.match(q.get('state'), /^[a-f0-9]{64}$/);
          next = '/auth/callback?code=offline-code&amp;state=' + q.get('state');
        } else {
          assert.equal(path, '/auth/callback');
          assert.equal(next, '/');
        }
        delete out.location;
        return await route.fulfill({
          headers: out,
          contentType: 'text/html',
          body: `<a href="${next}">Continue</a>`,
        });
      }
      await route.fulfill({ status: response.status, headers: out, body: await response.text() });
    } catch (e) {
      errors.push(e);
      await route.abort();
    }
  });
  t.after(() => assert.deepEqual(errors, []));
}
