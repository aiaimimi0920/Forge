// Local workerd + disposable D1. Session resolution, not issuer capacity.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { digest } from '../server/db.js';

const seconds = Number(process.argv[2]);
assert(Number.isInteger(seconds) && seconds >= 5 && seconds <= 1800);
assert.equal(resolve(), resolve(process.env.FORGE_RESTORE_ROOT, 'source'));
const origin = 'https://pressure.example.invalid';
const key = crypto.randomUUID();
const settings = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../server/index.js', import.meta.url))],
  bundle: true,
  write: false,
  format: 'esm',
});
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: 'forge-pressure',
        compatibilityDate: settings.compatibility_date,
        compatibilityFlags: settings.compatibility_flags,
        manifest: {
          modulesRoot: resolve(),
          mainModule: 'test.mjs',
          modules: { 'test.mjs': { type: 'esm', contents: outputFiles[0].text } },
        },
        env: {
          DB: { type: 'd1', id: 'pressure' },
          FORGE_ORIGIN: { type: 'text', value: origin },
          FORGE_ADMIN_KEY: { type: 'text', value: key },
        },
      },
      dev: { outboundService: { type: 'fetcher', handler: () => Response.error() } },
    },
  ],
});
const samples = new Map();
const count = 16;
const projectIds = [];
const viewers = [];
async function post(user, op, data, expected = 200, measure = false) {
  const start = performance.now();
  const response = await mf.dispatchFetch(origin + '/api/' + op, {
    redirect: 'manual',
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...user.headers },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  assert.equal(response.status, expected, op + ' HTTP ' + response.status);
  if (measure) {
    const key = op + ':' + expected;
    if (!samples.has(key)) samples.set(key, []);
    samples.get(key).push(performance.now() - start);
  }
  return result;
}
const admin = { headers: { Authorization: 'Bearer ' + key } };
async function prepare() {
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = await readFile(resolve('migrations', file), 'utf8');
    await db.batch(
      sql
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  }
  await post(admin, 'naccount', { clientId: 'offline', callback: origin + '/auth/callback' });
  for (let i = 0; i < count; i++) {
    const { id: project } = await post(admin, 'project', { name: 'Private ' + i, language: 'python' });
    const { id } = await post(admin, 'access', {
      project,
      subject: 'offline-' + i,
      role: 'viewer',
      name: 'Viewer ' + i,
    });
    const value = crypto.randomUUID();
    await db
      .prepare('INSERT INTO sessions VALUES(?,?,?)')
      .bind(await digest(value), id + ':oidc:offline', Date.now() + 3600000)
      .run();
    projectIds.push(project);
    viewers.push({
      id,
      project,
      headers: { Cookie: 'forge=' + value, 'CF-Connecting-IP': '192.0.2.' + (i + 1) },
    });
  }
}
async function read(user, index, revoked) {
  const api = (op, data = {}, status = 200) => post(user, op, data, status, true);
  const me = await api('me');
  assert.equal(me.role, revoked ? 'guest' : 'viewer');
  assert.equal(me.id, revoked ? undefined : user.id);
  const projects = await api('projects');
  assert.deepEqual(
    projects.map((p) => p.id),
    revoked ? [] : [user.project],
  );
  const result = await api('workspace', { project: user.project }, revoked ? 403 : 200);
  if (!revoked) {
    assert.equal(result.project.id, user.project);
    assert.deepEqual(result.people, []);
  }
  await api('workspace', { project: projectIds[(index + 1) % count] }, 403);
}
try {
  await prepare();
  const start = performance.now();
  const midpoint = Math.floor(seconds / 2);
  let missed = 0;
  const rounds = [];
  for (let i = 0; i < seconds; i++) {
    const tick = performance.now();
    if (i === midpoint) await post(admin, 'revoke', { id: viewers[0].id });
    await Promise.all(viewers.map((user, j) => read(user, j, j === 0 && i >= midpoint)));
    const duration = performance.now() - tick;
    rounds.push(duration);
    const remaining = 1000 - duration;
    if (remaining > 0) await delay(remaining);
    else {
      missed++;
      if (missed <= 10) console.log('slow round', i + 1, Math.round(duration), 'ms');
    }
  }
  const elapsed = performance.now() - start;
  const total = [...samples.values()].reduce((sum, values) => sum + values.length, 0);
  assert.equal(total, seconds * count * 4);
  assert.equal(samples.get('workspace:403').length, seconds * count + seconds - midpoint);
  for (const [name, values] of samples) {
    values.sort((a, b) => a - b);
    const pct = (p) => +values[Math.ceil(p * values.length) - 1].toFixed(1);
    console.log(name, { requests: values.length, p50ms: pct(0.5), p95ms: pct(0.95), p99ms: pct(0.99) });
  }
  rounds.sort((a, b) => a - b);
  console.log({
    total,
    elapsedSeconds: +(elapsed / 1000).toFixed(2),
    missed,
    viewers: count,
    roundP95ms: Math.round(rounds[Math.ceil(seconds * 0.95) - 1]),
    worstRoundMs: Math.round(rounds.at(-1)),
  });
  assert.equal(missed, 0, 'one or more concurrent rounds exceeded one second');
} finally {
  await mf.dispose();
}
