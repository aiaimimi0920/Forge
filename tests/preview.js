// Exercise the real SpringBok contract and migrations with in-memory provider doubles.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { previews, boundary } from '../.sba/preview.mjs';
const { executeApplication } = await import(
  pathToFileURL(resolve(process.argv[2] || '../SpringBok/sdk/application.mjs')).href
);
const manifest = JSON.parse(readFileSync('.sba/manifest.json', 'utf8'));
const environment = 'test-0123456789ab',
  accountId = 'a'.repeat(32);
const config = (name, id) => ({
  accountId,
  server: { name: name + '-forge', url: 'https://' + name + '-forge.example.workers.dev' },
  database: { id, name: name + '-forge-database' },
  bucket: { id: name + '-forge-bucket' },
});
const inventory = (c) =>
  [
    ['resource-database', 'd1', c.database.id, c.database.name],
    ['resource-bucket', 'r2', c.bucket.id, c.bucket.id],
    ['target-0', 'worker', c.server.name, c.server.name],
  ].map(([key, kind, remoteId, name]) => ({ key, kind, remoteId, name, accountId }));
const c = config(environment, crypto.randomUUID()),
  original = config('forge-live', crypto.randomUUID());
const task = (n) => 'dc-' + String(n).repeat(32),
  sha = (n) => String(n).repeat(40);
const previous = { sourceSha: sha(1), applicationVersion: '0.0.9' };
const source = {
  ...previous,
  instanceId: task(1),
  taskId: task(2),
  environment: 'live',
  configuration: original,
  resources: inventory(original),
  resultDigest: 'a'.repeat(64),
};
const request = {
  schemaVersion: 3,
  action: 'preview',
  taskId: task(3),
  repository: 'example/forge',
  applicationVersion: manifest.version,
  applicationId: manifest.id,
  environment,
  sourceSha: sha(2),
  previous,
  configuration: c,
  context: { source, resources: inventory(c), urls: [] },
};
assert.throws(() => boundary({ ...request, environment: 'live' }));
assert.throws(() => boundary({ ...request, configuration: original }));
const withDomain = structuredClone(request);
const prior = withDomain.context.source;
const publicSite = 'https://forge.aiaimimi.com';
prior.configuration.server.customOrigin = publicSite;
assert.throws(() => boundary(withDomain));
prior.resources.push({ key: 'target-1', kind: 'domain', remoteId: publicSite, name: publicSite, accountId });
boundary(withDomain);
withDomain.configuration.server.customOrigin = publicSite;
assert.throws(() => boundary(withDomain));
const src = new DatabaseSync(':memory:'),
  dst = new DatabaseSync(':memory:');
const migrate = (db, file) => db.exec(readFileSync('migrations/' + file + '.sql', 'utf8'));
migrate(src, '0001_core');
src
  .prepare('INSERT INTO records(id,scope,kind,data,created) VALUES(?,?,?,?,?)')
  .run(crypto.randomUUID(), 'root', 'project', JSON.stringify({ language: 'cpp', name: 'private-title' }), 1);
const path = '/d1/database/' + c.database.id,
  bucket = '/r2/buckets/' + c.bucket.id,
  worker = '/workers/scripts/' + c.server.name;
const remote = new Map([
  [path, { uuid: c.database.id, name: c.database.name }],
  [bucket, { name: c.bucket.id }],
]);
let object,
  extraObject,
  deleted = 0;
const cf = async (ctx, p, body, method) => {
  if (method === 'DELETE') {
    assert([path, bucket, worker].includes(p));
    assert(remote.delete(p));
    deleted++;
    return true;
  }
  if (p.startsWith(bucket + '/objects?')) {
    const key = 'preview/' + task(3) + '.json';
    if (p === bucket + '/objects?per_page=1') return [{ key }];
    assert.equal(p, bucket + '/objects?per_page=1&start_after=' + encodeURIComponent(key));
    return extraObject ? [{ key: 'unrelated' }] : [];
  }
  if (!body) return remote.get(p.replace('/settings', '')) ?? null;
  const db = p === path + '/query' ? dst : src;
  if (db === src) {
    assert.equal(p, '/d1/database/' + original.database.id + '/query');
    assert(body.sql.startsWith('SELECT '));
  }
  return [{ success: true, results: db.prepare(body.sql).all(...body.params) }];
};
const wrangler = async (ctx, args) => {
  if (args[1] === 'execute') migrate(dst, '0001_core');
  else if (args[1] === 'migrations')
    for (const file of ['0002_access', '0003_operations']) {
      migrate(dst, file);
      dst.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(file + '.sql');
    }
  else if (args[0] === 'deploy')
    remote.set(worker, {
      bindings: [
        { name: 'DB', type: 'd1', database_id: c.database.id },
        { name: 'STORE', type: 'r2_bucket', bucket_name: c.bucket.id },
        { name: 'FORGE_PREVIEW', type: 'plain_text', text: task(3) },
        { name: 'FORGE_REVISION', type: 'plain_text', text: request.sourceSha },
      ],
    });
  else {
    assert.equal(args[3], c.bucket.id + '/preview/' + task(3) + '.json');
    if (args[2] === 'delete') object = null;
  }
};
globalThis.fetch = async (url) => {
  assert.equal(url, c.server.url + '/api/projects');
  return new Response('', { status: 403, headers: { 'X-Forge-Preview': task(3) } });
};
const run = (request) =>
  executeApplication({
    manifest,
    request,
    environment: {},
    checkpoint: async () => {},
    adapter: previews({
      settings: (ctx) => ctx.request.configuration,
      cf,
      ready: async () => true,
      prepare: async () => {},
      guard: async (ctx, fresh) => {
        assert.equal(remote.has(worker), ctx.request.action === 'destroy-preview');
        if (fresh) assert.equal(dst.prepare('SELECT count(*) n FROM sqlite_master').get().n, 0);
      },
      wrangler,
      files: {
        writeFile: async (_, s) => {
          object = s;
        },
        readFile: async () => object,
      },
    }),
  });
const first = await run(request);
assert.equal(first.status, 'succeeded', JSON.stringify(first.diagnostics));
assert(!object.includes('private-title'));
assert.equal(dst.prepare('SELECT count(*) n FROM records').get().n, 1);
const cleanup = {
  ...request,
  action: 'destroy-preview',
  taskId: task(4),
  previous: { sourceSha: request.sourceSha, applicationVersion: manifest.version },
  context: {
    instanceId: task(3),
    previewTaskId: task(3),
    resources: inventory(c),
    resultDigest: 'b'.repeat(64),
  },
};
const saved = object;
object = 'tampered';
assert.notEqual((await run(cleanup)).status, 'succeeded');
assert.equal(deleted, 0);
object = saved;
const revision = remote.get(worker).bindings.find((b) => b.name === 'FORGE_REVISION');
revision.text = sha(4);
assert.notEqual((await run(cleanup)).status, 'succeeded');
assert.equal(deleted, 0);
revision.text = request.sourceSha;
extraObject = true;
assert.notEqual((await run(cleanup)).status, 'succeeded');
assert.equal(deleted, 0);
extraObject = false;
const last = await run(cleanup);
assert.equal(last.status, 'succeeded', JSON.stringify(last.diagnostics));
assert.equal(deleted, 3);
assert.equal(object, null);
assert.equal(src.prepare('SELECT count(*) n FROM records').get().n, 1);
src.close();
dst.close();
console.log('SpringBok SDK: isolated preview, migrations, tamper denial, cleanup passed (offline providers)');
