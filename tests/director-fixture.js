import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import worker from '../server/index.js';
import { fixture, origin } from './oidc-fixture.js';
import { routeBrowser } from './browser-fixture.js';

export async function directorFixture(t, name) {
  const { env, claims, db } = await fixture(t, { liveClock: true }),
    objects = new Map();
  const browser = await chromium.launch({
    channel: process.env.FORGE_TEST_BROWSER || 'chrome',
    headless: true,
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await routeBrowser(t, context, env, claims);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const el = (selector) => page.locator(selector);
  const click = (selector) => el(selector).click();
  env.STORE = {
    put: (key, value) => objects.set(key, value),
    get: (key) => (objects.has(key) ? { text: () => objects.get(key) } : null),
  };
  const client = (token) => async (op, data) => {
    const res = await worker.fetch(
      new Request(origin + '/api/' + op, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(data),
      }),
      env,
    );
    assert.equal(res.status, 200, op);
    return res.json();
  };
  const admin = client(env.FORGE_ADMIN_KEY);
  const project = (await admin('project', { name, language: 'python' })).id;
  const grant = (role, name = role) => admin('access', { project, role, name });
  const { simulate, unit } = await import('./orch-fixture.js');
  const n = await unit(db, project, '本机验收节点');
  const simulateUnit = (op, x) => simulate(db, n, op, x);
  return { simulateUnit, page, el, click, errors, admin, project, grant, client, origin };
}
