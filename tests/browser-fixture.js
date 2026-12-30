import assert from 'node:assert/strict';
import worker from '../server/index.js';
import { fixture, origin, client, redirect, metadata } from './oidc-fixture.js';

export async function prepareBrowser(t, context) {
  const { env, sqlite, db, claims } = await fixture(t, { liveClock: true });
  const objects = new Map();
  env.STORE = { put: (k, v) => objects.set(k, v), get: (k) => ({ text: () => objects.get(k) }) };
  const { arenaApi } = await import('../server/arena.js');
  const api = (op, x) => {
    db.audit({ id: 'admin' }, op);
    return arenaApi(db, { role: 'admin', id: 'admin' }, op, x);
  };
  const project = (await api('project', { name: '实验场 · Orch', language: 'python' })).id;
  await api('project', { name: 'Other', language: 'python' });
  const { unit, simulate } = await import('./orch-fixture.js');
  const n = await unit(db, project, 'Fixture unit');
  for (let i = 1; i <= 8; i++) {
    const code = 'F00' + i;
    const draft = await api('draft', {
      project,
      problem: {
        title: 'Double ' + i,
        code,
        statement: 'Double',
        type: 'standard',
        cases: [{ tier: 'official', input: '2', expected: '4' }],
      },
    });
    const version = await api('publish', { id: draft.id, rev: draft.rev });
    const { id: arena } = await api('arena', { version: version.id, title: 'fixture' });
    if (i !== 8) continue;
    const job = await api('submit', { arena, language: 'python', files: { 'main.py': 'print(4)' } });
    const t = await simulate(
      db,
      n,
      'claim',
      { environment: 'fixture', profiles: ['standard'] },
      true,
      true,
      '4300:4300:4300',
      'io',
    );
    assert.equal(t.job, job.id);
    db.audit({ id: 'orch' }, 'orch.complete');
    await simulate(db, n, 'result', {
      job: t.job,
      index: t.index,
      token: t.token,
      report: { status: 'ok', score: 1, cpu: 1, memory: 1, p95: 1, p99: 1, ms: 1 },
    });
  }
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
