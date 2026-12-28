// Shared, synthetic workerd fixture. No deployment bindings or issuer traffic.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { digest } from '../server/db.js';

export async function localWorker(name, storage = false) {
  const origin = `https://${name}.example.invalid`;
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
          name: `forge-${name}`,
          compatibilityDate: settings.compatibility_date,
          compatibilityFlags: settings.compatibility_flags,
          manifest: {
            modulesRoot: resolve(),
            mainModule: 'test.mjs',
            modules: { 'test.mjs': { type: 'esm', contents: outputFiles[0].text } },
          },
          env: {
            DB: { type: 'd1', id: name },
            ...(storage ? { STORE: { type: 'r2', name } } : {}),
            FORGE_ORIGIN: { type: 'text', value: origin },
            FORGE_ADMIN_KEY: { type: 'text', value: key },
          },
        },
        dev: { outboundService: { type: 'fetcher', handler: () => Response.error() } },
      },
    ],
  });
  async function request(user, op, data) {
    const response = await mf.dispatchFetch(origin + '/api/' + op, {
      redirect: 'manual',
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...user.headers },
      body: JSON.stringify(data),
    });
    return { status: response.status, result: await response.json() };
  }
  async function post(user, op, data, expected = 200) {
    const { status, result } = await request(user, op, data);
    assert.equal(status, expected, op + ' HTTP ' + status);
    return result;
  }
  const admin = { headers: { Authorization: 'Bearer ' + key } };
  try {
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
    async function session(project, role, i) {
      const { id } = await post(admin, 'access', {
        project,
        subject: 'offline-' + i,
        role,
        name: role + ' ' + i,
      });
      const value = crypto.randomUUID();
      await db
        .prepare('INSERT INTO sessions VALUES(?,?,?)')
        .bind(await digest(value), id + ':oidc:offline', Date.now() + 3600000)
        .run();
      return { id, project, headers: { Cookie: 'forge=' + value, 'CF-Connecting-IP': '192.0.2.' + (i + 1) } };
    }
    return { admin, post, request, session, dispose: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}
