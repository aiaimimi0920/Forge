// Offline measurement only. Supply an isolated archive of Forge 5b93a8d, never a live checkout.
import { registerHooks } from 'node:module';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { setup } from './database.js';
import { client } from '../../Orchestrator/apps/orch-compute/hub.js';
const base = resolve(process.argv[2]);
registerHooks({
  resolve(id, ctx, next) {
    return ['zod', 'jose'].includes(id) ? next(id, { ...ctx, parentURL: import.meta.url }) : next(id, ctx);
  },
});
const { default: worker } = await import(pathToFileURL(resolve(base, 'server/index.js')));
const { env, sqlite } = setup({ after() {} }),
  blobs = new Map();
env.STORE = { put: (k, v) => blobs.set(k, v), get: (k) => ({ text: () => blobs.get(k) }) };
env.FORGE_ADMIN_KEY = crypto.randomUUID();
const server = createServer(async (req, res) => {
  const parts = [];
  for await (const b of req) parts.push(b);
  const out = await worker.fetch(
    new Request('http://127.0.0.1' + req.url, {
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(parts),
    }),
    env,
  );
  res.writeHead(out.status, { 'Content-Type': 'application/json' });
  res.end(await out.text());
});
let child;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port,
    admin = client(origin, env.FORGE_ADMIN_KEY);
  const project = (await admin('/api/project', { name: 'isolated', language: 'python' })).id;
  const grant = async (role) =>
    (await admin('/api/access', { project, role, name: role, trusted: true })).token;
  const user = client(origin, await grant('member'));
  const image = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', 'rust:1.98.0-bookworm'], {
    encoding: 'utf8',
  }).trim();
  child = spawn(
    'python',
    [
      '-B',
      '-u',
      '-c',
      `import sys,json
from runner.__main__ import work,api,WarmCache
from runner.sandbox import timings
import contextlib,io
cache=WarmCache()
for line in sys.stdin:
    trace=[]
    timings.set(trace)
    with contextlib.redirect_stdout(io.StringIO()):
        assert work(lambda op,p:api(op,p,short_lease=True),{'standard':sys.argv[1]},cache)
    print(json.dumps([s['mode'] for s in trace]))`,
      image,
    ],
    {
      cwd: base,
      windowsHide: true,
      env: { ...process.env, FORGE_URL: origin, FORGE_KEY: await grant('runner') },
    },
  );
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const draft = await admin('/api/draft', {
    project,
    problem: {
      code: 'Double',
      title: 'Double',
      type: 'standard',
      statement: 'Double',
      languages: ['python'],
      cases: [7, 15].map((n) => ({ tier: 'official', input: String(n), expected: String(n * 2) })),
    },
  });
  const version = await admin('/api/publish', { id: draft.id, rev: draft.rev });
  const arena = (await admin('/api/arena', { version: version.id, title: 'isolated' })).id;
  for (const seed of [1, 2]) {
    const start = Date.now();
    const { id } = await user('/api/submit', {
      arena,
      language: 'python',
      files: { 'main.py': 'print(int(input()) * 2)\n# do_not_disclose' },
      params: { seed },
    });
    const modes = [];
    for (let i = 0; i < 2; i++) {
      child.stdin.write('next\n');
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(20000) });
      modes.push(JSON.parse(line));
    }
    const result = await admin('/api/job', { id, poll: true });
    assert.equal(result.state, 'done');
    assert.ok(JSON.stringify(await user('/api/board', { id: arena })).includes(id));
    console.log({ seed, elapsedMs: Date.now() - start, queueMs: result.queueMs, modes });
  }
} finally {
  child?.kill();
  server.close();
  server.closeAllConnections();
  sqlite.close();
}
