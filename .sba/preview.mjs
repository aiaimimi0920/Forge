// Only the source's catalog structure is needed for this rehearsal. No source
// secrets, executable material, user names, test data or active jobs are copied.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const check = (x) => {
  if (!x) throw Error('PREVIEW_GUARD_FAILED');
};
function inventory(c, rows) {
  const expected = [
    ['resource-database', 'd1', c.database.id, c.database.name],
    ['resource-bucket', 'r2', c.bucket.id, c.bucket.id],
    ['target-0', 'worker', c.server.name, c.server.name],
  ];
  if (c.server.customOrigin)
    expected.push(['target-1', 'domain', c.server.customOrigin, c.server.customOrigin]);
  check(
    rows.length === expected.length &&
      expected.every(([key, kind, id, name]) =>
        rows.some(
          (r) =>
            r.key === key &&
            r.accountId === c.accountId &&
            r.kind === kind &&
            r.remoteId === id &&
            r.name === name,
        ),
      ),
  );
}
export function boundary({ environment, configuration: c, context, action }) {
  check(/^test-[a-f0-9]{12}$/.test(environment));
  check(!c.server.customOrigin);
  check(
    c.server.name === environment + '-forge' &&
      c.database.name === environment + '-forge-database' &&
      c.bucket.id === environment + '-forge-bucket',
  );
  inventory(c, context.resources);
  if (action === 'preview') {
    const source = context.source.configuration;
    inventory(source, context.source.resources);
    check(
      source.accountId === c.accountId &&
        source.database.id !== c.database.id &&
        source.bucket.id !== c.bucket.id &&
        source.server.name !== c.server.name &&
        context.urls.length === 0,
    );
  } else check(action === 'destroy-preview');
}
export const projection =
  "SELECT id,kind,scope,rev,created,json_extract(data,'$.language') AS language,json_extract(data,'$.type') AS type,json_extract(data,'$.version') AS version,json_extract(data,'$.mode') AS mode FROM records WHERE kind IN ('project','version','arena') ORDER BY id LIMIT 10001";
export function catalog(rows) {
  check(rows.length > 0 && rows.length <= 10000);
  return rows.map(({ id, kind, scope, rev, created, language, type, version, mode }) => {
    const data =
      kind === 'project'
        ? { language, public: false }
        : kind === 'version'
          ? { type, public: false }
          : { version, mode, counts: {}, frozen: true };
    return { id, kind, scope, rev, created, data: JSON.stringify(data) };
  });
}
export function previews({ settings, cf, ready, wrangler, prepare, guard, files = { readFile, writeFile } }) {
  let copy, proof;
  const dbPath = (c) => '/d1/database/' + c.database.id;
  const bucketPath = (c) => '/r2/buckets/' + c.bucket.id;
  const workerPath = (c) => '/workers/scripts/' + c.server.name;
  const query = async (ctx, c, sql, params = []) => {
    const result = await cf(ctx, dbPath(c) + '/query', { sql, params });
    check(result.length === 1 && result[0].success && Array.isArray(result[0].results));
    return result[0].results;
  };
  async function resources(ctx) {
    boundary(ctx.request);
    const c = settings(ctx);
    const [db, bucket, worker] = await Promise.all(
      [dbPath(c), bucketPath(c), workerPath(c) + '/settings'].map((p) => cf(ctx, p, undefined, 'GET', true)),
    );
    if (db) check(db.uuid === c.database.id && db.name === c.database.name);
    if (bucket) check(bucket.name === c.bucket.id);
    return [db, bucket, worker];
  }
  const probe = async (ctx) =>
    (await resources(ctx)).map((r, i) => ({
      key: ['resource-database', 'resource-bucket', 'target-0'][i],
      versionDigest: hash(JSON.stringify(r)),
    }));
  const source = (ctx) => ctx.request.context.source.configuration;
  const summary = async (ctx) => catalog(await query(ctx, source(ctx), projection));
  const marker = (ctx) => ctx.request.context.previewTaskId || ctx.request.taskId;
  const object = (ctx) => settings(ctx).bucket.id + '/preview/' + marker(ctx) + '.json';
  const targetRows = async (ctx) =>
    query(ctx, settings(ctx), 'SELECT id,kind,scope,rev,created,data FROM records ORDER BY id LIMIT 10001');
  async function preflight(ctx) {
    boundary(ctx.request);
    const [db, bucket, worker] = await resources(ctx);
    check(db && bucket && !worker);
    const original = { ...ctx, request: { ...ctx.request, action: 'verify', configuration: source(ctx) } };
    check(await ready(original, ctx.request.context.source.sourceSha));
    copy = await summary(ctx);
    proof = { id: hash(JSON.stringify(copy)), createdAt: Date.now() };
    await prepare(ctx);
  }
  async function migrate(ctx) {
    const c = settings(ctx);
    await guard(ctx, true);
    // Load the real v1 schema, populate the isolated copy, then migrate it.
    await wrangler(ctx, ['d1', 'execute', 'DB', '--remote', '--file', 'migrations/0001_core.sql', '--yes']);
    await query(
      ctx,
      c,
      'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
    );
    await query(ctx, c, 'INSERT INTO d1_migrations(name) VALUES(?)', ['0001_core.sql']);
    for (let i = 0; i < copy.length; i += 80) {
      await query(
        ctx,
        c,
        "INSERT INTO records(id,kind,scope,rev,created,data) SELECT value->>'$.id',value->>'$.kind',value->>'$.scope',value->>'$.rev',value->>'$.created',value->>'$.data' FROM json_each(?)",
        [JSON.stringify(copy.slice(i, i + 80))],
      );
    }
    await wrangler(ctx, ['d1', 'migrations', 'apply', 'DB', '--remote', '--force']);
    await query(ctx, c, 'CREATE TABLE forge_preview(task TEXT PRIMARY KEY,digest TEXT NOT NULL)');
    await query(ctx, c, 'INSERT INTO forge_preview VALUES(?,?)', [marker(ctx), proof.id]);
    await files.writeFile('preview.json', JSON.stringify(copy), { flag: 'wx', mode: 0o600 });
    await wrangler(ctx, ['r2', 'object', 'put', object(ctx), '--remote', '--file', 'preview.json']);
    await guard(ctx);
    await wrangler(ctx, ['deploy']);
  }
  async function owned(ctx) {
    const c = settings(ctx),
      [db, bucket, worker] = await resources(ctx);
    check(db && bucket && worker);
    const bindings = worker.bindings;
    check(
      bindings.some((b) => b.name === 'FORGE_PREVIEW' && b.type === 'plain_text' && b.text === marker(ctx)) &&
        bindings.some(
          (b) => b.name === 'FORGE_REVISION' && b.type === 'plain_text' && b.text === ctx.request.sourceSha,
        ) &&
        !bindings.some((b) => ['FORGE_ADMIN_KEY', 'NACCOUNT_CLIENT_ID'].includes(b.name)) &&
        bindings.some(
          (b) =>
            b.name === 'DB' &&
            b.type === 'd1' &&
            (b.database_id ?? b.id) === c.database.id &&
            (b.id ?? b.database_id) === c.database.id,
        ) &&
        bindings.some((b) => b.name === 'STORE' && b.type === 'r2_bucket' && b.bucket_name === c.bucket.id),
    );
    const rows = await query(ctx, c, 'SELECT task,digest FROM forge_preview');
    check(rows.length === 1 && rows[0].task === marker(ctx));
    await wrangler(ctx, ['r2', 'object', 'get', object(ctx), '--remote', '--file', 'preview-check.json']);
    check(hash(await files.readFile('preview-check.json')) === rows[0].digest);
    return rows[0].digest;
  }
  function lifecycle(ctx, status) {
    return ctx.request.context.resources.map(({ key }) => ({ key, status }));
  }
  async function verify(ctx) {
    check((await owned(ctx)) === proof.id);
    const after = await targetRows(ctx);
    check(
      after.length === copy.length &&
        after.every((r, i) => Object.keys(copy[i]).every((k) => r[k] === copy[i][k])),
    );
    const latest = await query(
      ctx,
      settings(ctx),
      "SELECT name FROM d1_migrations WHERE name='0003_operations.sql'",
    );
    check(latest.length === 1 && (await ready(ctx, ctx.request.sourceSha, true)));
    const forbidden = await fetch(settings(ctx).server.url + '/api/projects', {
      method: 'POST',
      redirect: 'error',
      signal: ctx.signal,
    });
    check(forbidden.status === 403 && forbidden.headers.get('X-Forge-Preview') === marker(ctx));
    check(hash(JSON.stringify(await summary(ctx))) === proof.id);
    return {
      checks: ['snapshot-copied', 'migration-verified', 'source-unchanged', 'side-effects-isolated'].map(
        (id) => ({ id, passed: true }),
      ),
      lifecycle: { resources: lifecycle(ctx, 'created'), urls: [], snapshot: proof },
    };
  }
  async function destroy(ctx) {
    await guard(ctx);
    await owned(ctx);
    const c = settings(ctx);
    const path = bucketPath(c) + '/objects?per_page=1';
    const markerKey = object(ctx).slice(c.bucket.id.length + 1);
    const first = await cf(ctx, path);
    check(first.length === 1 && first[0].key === markerKey);
    // Some R2 endpoints omit pagination metadata. Prove the tail is empty too.
    const tail = await cf(ctx, path + '&start_after=' + encodeURIComponent(markerKey));
    check(tail.length === 0);
    await cf(ctx, workerPath(c), undefined, 'DELETE');
    await wrangler(ctx, ['r2', 'object', 'delete', object(ctx), '--remote']);
    await cf(ctx, bucketPath(c), undefined, 'DELETE');
    await cf(ctx, dbPath(c), undefined, 'DELETE');
  }
  return {
    preview: {
      steps: [
        { id: 'inspect-copy', readOnly: true, run: preflight },
        { id: 'migrate-copy', run: migrate, probe },
      ],
      verify,
    },
    'destroy-preview': {
      steps: [
        {
          id: 'check-boundary',
          readOnly: true,
          run: async (ctx) => {
            boundary(ctx.request);
            await prepare(ctx);
          },
        },
        { id: 'remove-preview', run: destroy, probe },
      ],
      async verify(ctx) {
        check((await resources(ctx)).every((r) => r === null));
        return {
          checks: [{ id: 'preview-removed', passed: true }],
          lifecycle: { resources: lifecycle(ctx, 'removed') },
        };
      },
    },
  };
}
