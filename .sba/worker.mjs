import { execFile } from 'node:child_process';
import { previews } from './preview.mjs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import * as filesystem from 'node:fs/promises';
const check = (ok) => {
  if (!ok) throw Error('FORGE_CHECK_FAILED');
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const config = 'forge.sba.json';
function settings(ctx) {
  const c = ctx.request.configuration;
  check(
    /^[a-f0-9]{32}$/.test(c.accountId) &&
      /^[a-z0-9-]{2,63}$/.test(c.server.name) &&
      /^[a-z0-9-]{3,63}$/.test(c.bucket.id) &&
      /^[a-z0-9-]{2,63}$/.test(c.database.name) &&
      /^[a-f0-9-]{36}$/.test(c.database.id),
  );
  const u = new URL(c.server.url);
  if (c.server.naccountClientId) check(/^[A-Za-z0-9._:-]{1,120}$/.test(c.server.naccountClientId));
  check(
    u.origin === c.server.url &&
      u.protocol === 'https:' &&
      u.hostname.split('.').length === 4 &&
      u.hostname.startsWith(c.server.name + '.') &&
      u.hostname.endsWith('.workers.dev') &&
      !u.port,
  );
  return c;
}
async function ready(ctx, sha, published = false) {
  const c = settings(ctx);
  // A new workers.dev route can lag publication. Only retry the public GET, never a write.
  for (const ms of published ? [0, 1000, 2500, 5000, 10000] : [0]) {
    if (ms) await delay(ms, undefined, { signal: ctx.signal });
    try {
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(6000)]);
      const res = await fetch(c.server.url + '/health', { signal, redirect: 'error' });
      if (!res.ok) continue;
      const data = await res.json();
      if (data.ready === true && data.service === 'forge' && data.revision === sha && data.schema === 1)
        return true;
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (!published || !['SyntaxError', 'TypeError', 'TimeoutError'].includes(error.name)) throw error;
    }
  }
  return false;
}
async function cf(ctx, path, body, method = body ? 'POST' : 'GET', allowAbsent = false) {
  const c = settings(ctx);
  const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + c.accountId + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + ctx.secret('CLOUDFLARE_API_TOKEN'),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: ctx.signal,
  });
  const text = await r.text();
  if (method === 'DELETE' && r.ok && !text.trim()) return true;
  const data = JSON.parse(text);
  if (
    r.status === 404 &&
    method === 'GET' &&
    data.success === false &&
    Array.isArray(data.errors) &&
    data.errors.length === 1
  ) {
    const code = data.errors[0].code;
    if (path === '/workers/scripts/' + c.server.name + '/settings' && code === 10007) return null;
    if (allowAbsent && path === '/d1/database/' + c.database.id && code === 7404 && data.result === null)
      return null;
    if (allowAbsent && path === '/r2/buckets/' + c.bucket.id) {
      const { buckets } = await cf(ctx, '/r2/buckets?per_page=1000&name_contains=' + c.bucket.id);
      check(Array.isArray(buckets) && !buckets.some((b) => b.name === c.bucket.id));
      return null;
    }
  }
  check(r.ok && data.success === true);
  if (method === 'GET')
    check(
      data.result &&
        typeof data.result === 'object' &&
        Array.isArray(data.result) === path.includes('/objects?'),
    );
  if (path.startsWith('/r2/buckets?')) check(!data.result_info?.cursor);
  if (path.includes('/objects?'))
    check(data.result_info === undefined || data.result_info?.is_truncated === false);
  return data.result;
}
function bindings(c, worker, sha) {
  const has = (name, type, match = () => true) =>
    worker?.bindings?.some((b) => b.name === name && b.type === type && match(b));
  check(
    has(
      'DB',
      'd1',
      (b) => (b.database_id ?? b.id) === c.database.id && (b.id ?? b.database_id) === c.database.id,
    ) &&
      has('STORE', 'r2_bucket', (b) => b.bucket_name === c.bucket.id) &&
      has('FORGE_REVISION', 'plain_text', (b) => b.text === sha) &&
      has('FORGE_ADMIN_KEY', 'secret_text'),
  );
}
async function guard(ctx, fresh = false) {
  const c = settings(ctx);
  const bucket = '/r2/buckets/' + c.bucket.id;
  const [domain, managed, custom, existing] = await Promise.all([
    cf(ctx, '/workers/subdomain'),
    cf(ctx, bucket + '/domains/managed'),
    cf(ctx, bucket + '/domains/custom'),
    cf(ctx, '/workers/scripts/' + c.server.name + '/settings'),
  ]);
  check(
    domain.subdomain && c.server.url === 'https://' + c.server.name + '.' + domain.subdomain + '.workers.dev',
  );
  check(managed.enabled === false && Array.isArray(custom.domains) && custom.domains.length === 0);
  if (ctx.request.action === 'destroy-preview') return check(existing);
  if (ctx.request.action === 'update') {
    bindings(c, existing, ctx.request.previous.sourceSha);
    return check(await ready(ctx, ctx.request.previous.sourceSha));
  }
  check(existing === null);
  if (fresh) {
    const objects = await cf(ctx, bucket + '/objects?per_page=1');
    check(Array.isArray(objects) && objects.length === 0);
    const [catalog] = await cf(ctx, '/d1/database/' + c.database.id + '/query', {
      sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name != '_cf_KV' LIMIT 1",
    });
    check(catalog.success && catalog.results.length === 0);
  }
}
async function probe(ctx) {
  const c = settings(ctx),
    db = await cf(ctx, '/d1/database/' + c.database.id),
    bucket = await cf(ctx, '/r2/buckets/' + c.bucket.id),
    worker = await cf(ctx, '/workers/scripts/' + c.server.name + '/settings');
  check(db.uuid === c.database.id && db.name === c.database.name && bucket.name === c.bucket.id);
  return [
    { key: 'resource-database', versionDigest: hash(JSON.stringify([db.uuid, db.version, db.file_size])) },
    { key: 'resource-bucket', versionDigest: hash(JSON.stringify([bucket.name, bucket.creation_date])) },
    {
      key: 'target-0',
      versionDigest: hash(
        JSON.stringify(
          worker
            ? [
                worker.etag,
                worker.modified_on,
                worker.tags,
                worker.bindings
                  ?.filter((b) => ['DB', 'STORE', 'FORGE_REVISION'].includes(b.name))
                  .map((b) => [b.name, b.type, b.id, b.database_id, b.bucket_name, b.text])
                  .sort(),
              ]
            : null,
        ),
      ),
    },
  ];
}
export function adapters(exec = promisify(execFile), files = filesystem) {
  const { writeFile, readFile, mkdir, unlink } = files;
  async function wrangler(ctx, args) {
    const c = settings(ctx);
    if (args[0] === 'deploy') args = [...args, '--no-experimental-provision'];
    return exec(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '--config', config], {
      signal: ctx.signal,
      timeout: Math.max(1, ctx.remainingMs() - 2000),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CI: 'true',
        WRANGLER_SEND_METRICS: 'false',
        CLOUDFLARE_API_TOKEN: ctx.secret('CLOUDFLARE_API_TOKEN'),
        CLOUDFLARE_ACCOUNT_ID: c.accountId,
      },
    });
  }
  async function prepare(ctx) {
    const c = settings(ctx);
    const isolated = ['preview', 'destroy-preview'].includes(ctx.request.action);
    if (!isolated) check(/^[!-~]{32,256}$/.test(ctx.secret('FORGE_ADMIN_KEY')));
    await guard(ctx, true);
    await exec('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], {
      signal: ctx.signal,
      env: { HOME: process.env.HOME, PATH: process.env.PATH, CI: 'true' },
    });
    const base = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
    Object.assign(base, {
      name: c.server.name,
      workers_dev: true,
      preview_urls: false,
      vars: {
        FORGE_REVISION: ctx.request.sourceSha,
        FORGE_ORIGIN: c.server.url,
        NACCOUNT_CLIENT_ID: c.server.naccountClientId || undefined,
      },
      d1_databases: [{ binding: 'DB', database_id: c.database.id, database_name: c.database.name }],
      r2_buckets: [{ binding: 'STORE', bucket_name: c.bucket.id }],
    });
    if (isolated) {
      base.vars = {
        FORGE_REVISION: ctx.request.sourceSha,
        FORGE_PREVIEW: ctx.request.context.previewTaskId || ctx.request.taskId,
      };
      base.triggers = { crons: [] };
    }
    await writeFile(config, JSON.stringify(base), { flag: 'wx' });
    if (ctx.request.action !== 'destroy-preview') await wrangler(ctx, ['deploy', '--dry-run']);
  }
  async function publish(ctx) {
    await guard(ctx, true);
    await wrangler(ctx, ['d1', 'migrations', 'apply', 'DB', '--remote', '--force']);
    const file = '.forge/deploy.json';
    await mkdir('.forge', { recursive: true });
    await writeFile(file, JSON.stringify({ FORGE_ADMIN_KEY: ctx.secret('FORGE_ADMIN_KEY') }), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      await guard(ctx);
      await wrangler(ctx, ['deploy', '--secrets-file', file]);
    } finally {
      await unlink(file);
    }
    const c = settings(ctx);
    for (const ms of [0, 1000, 2500, 5000, 10000]) {
      if (ms) await delay(ms, undefined, { signal: ctx.signal });
      const worker = await cf(ctx, '/workers/scripts/' + c.server.name + '/settings');
      if (worker?.bindings?.some((b) => b.name === 'FORGE_REVISION' && b.text === ctx.request.sourceSha)) {
        bindings(c, worker, ctx.request.sourceSha);
        return;
      }
    }
    throw Error('FORGE_REVISION_UNCONFIRMED');
  }
  async function snapshot(ctx) {
    const c = settings(ctx);
    const sql = 'SELECT id,rev FROM records ORDER BY id LIMIT 10001';
    const rows = (await cf(ctx, '/d1/database/' + c.database.id + '/query', { sql }))[0].results;
    check(rows.length <= 10000);
    return rows;
  }
  let saved, backup;
  async function preserve(ctx) {
    await guard(ctx);
    saved = await snapshot(ctx);
    const name = settings(ctx).bucket.id + '/backup/' + ctx.request.taskId + '.sql';
    await wrangler(ctx, ['d1', 'export', 'DB', '--remote', '--skip-confirmation', '--output', 'backup.sql']);
    const bytes = await readFile('backup.sql');
    check(bytes.length > 0);
    await wrangler(ctx, ['r2', 'object', 'put', name, '--remote', '--file', 'backup.sql']);
    await wrangler(ctx, ['r2', 'object', 'get', name, '--remote', '--file', 'readback.sql']);
    backup = hash(bytes) === hash(await readFile('readback.sql'));
    check(backup);
  }
  const verify = async (ctx) => {
    const published = ctx.request.action !== 'verify';
    const passed = await ready(ctx, ctx.request.sourceSha, published);
    if (published && passed) {
      const c = settings(ctx);
      bindings(c, await cf(ctx, '/workers/scripts/' + c.server.name + '/settings'), ctx.request.sourceSha);
    }
    return { checks: [{ id: 'service-ready', passed }] };
  };
  const build = { id: 'build', readOnly: true, run: prepare },
    release = { id: 'publish', run: publish, probe };
  return {
    ...previews({ settings, cf, ready, wrangler, prepare, guard, files }),
    deploy: { steps: [build, release], verify },
    verify: { steps: [], verify },
    update: {
      steps: [build, { id: 'backup', run: preserve, probe }, release],
      async verify(ctx) {
        const after = new Map((await snapshot(ctx)).map((r) => [r.id, r.rev]));
        const result = await verify(ctx);
        result.checks.push(
          { id: 'backup-created', passed: backup },
          { id: 'data-preserved', passed: saved.every((r) => after.get(r.id) >= r.rev) },
        );
        return result;
      },
    },
  };
}
