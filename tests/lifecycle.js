// Real SDK and shipping adapter. Provider and child processes are isolated doubles.
// Use an explicit disposable root to also exercise native filesystem permissions.
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import * as native from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { adapters } from '../.sba/worker.mjs';
const { executeApplication } = await import(
  pathToFileURL(resolve(process.argv[2] || '../SpringBok/sdk/application.mjs')).href
);
const manifest = JSON.parse(readFileSync('.sba/manifest.json', 'utf8'));
const template = resolve('wrangler.jsonc');
const temp = process.argv[3] || process.env.FORGE_TEST_TMP;
const root = temp && resolve(temp, 'forge-lifecycle-' + crypto.randomUUID());
if (root) mkdirSync(root);
const memory = new Map();
const files = root
  ? native
  : {
      mkdir: async () => {},
      async writeFile(name, bytes, options) {
        if (options?.flag === 'wx') assert(!memory.has(name));
        if (name === '.forge/deploy.json') assert.equal(options.mode, 0o600);
        memory.set(name, Buffer.from(bytes));
      },
      async readFile(name, encoding) {
        assert(memory.has(name));
        return encoding ? memory.get(name).toString(encoding) : memory.get(name);
      },
      async unlink(name) {
        assert(memory.delete(name));
      },
    };
const c = {
  accountId: '0'.repeat(32),
  server: { name: 'forge-demo', url: 'https://forge-demo.example.workers.dev' },
  database: { name: 'forge-db', id: crypto.randomUUID() },
  bucket: { id: 'forge-bucket' },
};
const secrets = { FORGE_ADMIN_KEY: crypto.randomUUID(), CLOUDFLARE_API_TOKEN: crypto.randomUUID() };
const revision = '1'.repeat(40),
  next = '2'.repeat(40);
const db = '/d1/database/' + c.database.id,
  bucket = '/r2/buckets/' + c.bucket.id,
  worker = '/workers/scripts/' + c.server.name + '/settings';
let live,
  corrupt,
  dirty,
  fault,
  afterLoss,
  backup,
  writes = 0,
  migrations = 0;
const state = [{ id: crypto.randomUUID(), rev: 2 }];
const prefix = 'https://api.cloudflare.com/client/v4/accounts/' + c.accountId;
globalThis.fetch = async (url, opts) => {
  assert.equal(opts.redirect, 'error');
  if (url === c.server.url + '/health')
    return Response.json({ revision: live, ready: true, schema: 1, service: 'forge' });
  assert(url.startsWith(prefix));
  assert.equal(opts.headers.Authorization, 'Bearer ' + secrets.CLOUDFLARE_API_TOKEN);
  const path = url.slice(prefix.length);
  let result;
  if (path === db) result = { uuid: c.database.id, name: c.database.name };
  else if (path === bucket) result = { name: c.bucket.id };
  else if (path === '/workers/subdomain') result = { subdomain: fault === 'origin' ? 'foreign' : 'example' };
  else if (path === bucket + '/domains/managed') result = { enabled: fault === 'public' };
  else if (path === bucket + '/domains/custom') result = { domains: fault === 'custom' ? [{}] : [] };
  else if (path === bucket + '/objects?per_page=1') result = fault === 'objects' ? [{}] : [];
  else if (path === worker) {
    if (fault === 'empty') return Response.json({ success: true, result: null });
    if (!live)
      return Response.json(
        { success: false, errors: [{ code: fault === '404' ? 10000 : 10007 }] },
        { status: 404 },
      );
    result = {
      etag: live,
      bindings: [
        {
          name: 'DB',
          type: 'd1',
          id: c.database.id,
          database_id: fault === 'mismatch' ? crypto.randomUUID() : undefined,
        },
        { name: 'STORE', type: 'r2_bucket', bucket_name: c.bucket.id },
        { name: 'FORGE_REVISION', type: 'plain_text', text: fault === 'revision' ? next : live },
        { name: 'FORGE_ADMIN_KEY', type: fault === 'secret' ? 'plain_text' : 'secret_text' },
      ],
    };
  } else {
    assert.equal(path, db + '/query');
    const { sql } = JSON.parse(opts.body);
    assert(sql.startsWith('SELECT '));
    const rows = sql.includes('sqlite_master')
      ? dirty
        ? [{ name: 'existing' }]
        : []
      : afterLoss && live === next
        ? []
        : state;
    result = [{ success: true, results: rows }];
  }
  return Response.json({ success: true, result });
};
const command = async (file, args, opt) => {
  assert(!JSON.stringify(args).includes(secrets.FORGE_ADMIN_KEY));
  if (file === 'npm') {
    assert.equal(args[0], 'ci');
    assert(!opt.env.CLOUDFLARE_API_TOKEN);
    return;
  }
  assert.equal(file, process.execPath);
  const settings = JSON.parse(await files.readFile('forge.sba.json', 'utf8'));
  assert.equal(settings.d1_databases[0].database_id, c.database.id);
  assert.equal(settings.r2_buckets[0].bucket_name, c.bucket.id);
  assert(!JSON.stringify(settings).includes(secrets.FORGE_ADMIN_KEY));
  const [, cmd, op, sub, key] = args;
  if (cmd === 'deploy') assert(args.includes('--no-experimental-provision'));
  if (cmd === 'deploy' && op === '--dry-run') {
    if (fault === 'collision') live = '3'.repeat(40);
    return;
  }
  if (cmd === 'd1' && op === 'export') await files.writeFile('backup.sql', 'synthetic SQL');
  else if (cmd === 'r2' && sub === 'put') backup = [key, await files.readFile('backup.sql')];
  else if (cmd === 'r2' && sub === 'get') {
    assert.equal(key, backup[0]);
    await files.writeFile('readback.sql', corrupt ? 'invalid' : backup[1]);
  } else if (cmd === 'd1' && op === 'migrations') {
    assert(args.includes('--remote') && args.includes('--force'));
    migrations++;
    if (fault === 'late') live = '3'.repeat(40);
  } else {
    assert.equal(cmd, 'deploy');
    assert.equal(op, '--secrets-file');
    assert.equal(JSON.parse(await files.readFile(sub, 'utf8')).FORGE_ADMIN_KEY, secrets.FORGE_ADMIN_KEY);
    live = settings.vars.FORGE_REVISION;
    writes++;
  }
};
async function run(action, n) {
  if (root) {
    const dir = join(root, String(n));
    mkdirSync(dir);
    process.chdir(dir);
    copyFileSync(template, 'wrangler.jsonc');
  } else {
    memory.clear();
    memory.set('wrangler.jsonc', readFileSync(template));
  }
  const request = {
    schemaVersion: 3,
    action,
    taskId: 'dc-' + n.toString(16).padStart(32, '0'),
    repository: 'example/forge',
    applicationVersion: manifest.version,
    applicationId: manifest.id,
    environment: 'demo',
    sourceSha: action === 'deploy' ? revision : next,
    previous: null,
    configuration: c,
  };
  if (action === 'update') request.previous = { sourceSha: revision, applicationVersion: '0.0.9' };
  const result = await executeApplication({
    manifest,
    request,
    environment: secrets,
    adapter: adapters(command, files),
    checkpoint: async () => {},
  });
  assert(!(root ? existsSync('.forge/deploy.json') : memory.has('.forge/deploy.json')));
  assert(Object.values(secrets).every((s) => !JSON.stringify(result).includes(s)));
  if (n === 2 || n === 5) assert.equal(result.status, 'succeeded', JSON.stringify(result.diagnostics));
  return result.status;
}
const original = process.cwd();
try {
  dirty = true;
  assert.notEqual(await run('deploy', 1), 'succeeded');
  assert.equal(migrations, 0);
  dirty = false;
  let sample = 10;
  for (fault of ['404', 'empty', 'origin', 'public', 'custom', 'objects', 'collision']) {
    assert.notEqual(await run('deploy', sample++), 'succeeded', fault);
    assert.equal(migrations, 0);
    live = undefined;
  }
  fault = undefined;
  const savedKey = secrets.FORGE_ADMIN_KEY;
  for (const invalid of ['a'.repeat(257), 'a'.repeat(33) + ' ', 'a'.repeat(33) + '\n']) {
    secrets.FORGE_ADMIN_KEY = invalid;
    assert.notEqual(await run('deploy', sample++), 'succeeded');
    assert.equal(migrations, 0);
  }
  secrets.FORGE_ADMIN_KEY = savedKey;
  assert.equal(await run('deploy', 2), 'succeeded');
  assert.equal(live, revision);
  assert.notEqual(await run('deploy', 3), 'succeeded');
  assert.equal(writes, 1);
  for (fault of ['revision', 'secret', 'public', 'mismatch']) {
    assert.notEqual(await run('update', sample++), 'succeeded');
    assert.equal(backup, undefined);
  }
  fault = undefined;
  corrupt = true;
  assert.notEqual(await run('update', 4), 'succeeded');
  assert.equal(migrations, 1);
  assert.equal(writes, 1);
  corrupt = false;
  assert.equal(await run('update', 5), 'succeeded');
  assert.equal(live, next);
  assert.equal(writes, 2);
  live = revision;
  afterLoss = true;
  assert.notEqual(await run('update', 6), 'succeeded');
  assert.equal(writes, 3);
  live = undefined;
  fault = 'late';
  assert.notEqual(await run('deploy', sample++), 'succeeded');
  assert.equal(writes, 3);
  live = undefined;
  fault = 'secret';
  assert.notEqual(await run('deploy', sample++), 'succeeded');
  assert.equal(writes, 4);
  console.log(
    'SpringBok SDK offline: deploy/update, nonempty DB, duplicate install, damaged backup, lost records and secret cleanup verified',
  );
} finally {
  process.chdir(original);
}
