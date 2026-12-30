import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, copyFileSync, cpSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { setup } from './database.js';
import worker from '../server/index.js';
import { digest } from '../server/db.js';
import { client } from '../../Orchestrator/apps/orch-compute/hub.js';
import { controller } from '../../Orchestrator/apps/orch-compute/controller.js';

const dir = mkdtempSync(join(process.env.TEMP ?? '/tmp', 'of-')),
  base = fileURLToPath(new URL('../', import.meta.url)),
  root = resolve(base, '../Orchestrator');
const secret = () => randomBytes(32).toString('hex');
const children = [],
  cleanup = [];
function launch(name, args, env = {}) {
  const child = spawn(join(root, 'target/debug', name + (process.platform === 'win32' ? '.exe' : '')), args, {
    env: { ...process.env, ...env },
    cwd: dir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stderr.resume();
  return child;
}
const { env } = setup({ after: (fn) => cleanup.push(fn) }),
  objects = new Map();
env.FORGE_ADMIN_KEY = secret();
env.STORE = {
  put: (k, v) => objects.set(k, v),
  get: (k) => (objects.has(k) ? { text: () => objects.get(k) } : null),
};
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const out = await worker.fetch(
    new Request('http://127.0.0.1' + req.url, {
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks),
    }),
    env,
  );
  const text = await out.text();
  if (out.status >= 400) console.error(req.url, out.status, JSON.parse(text).error);
  res.writeHead(out.status, { 'Content-Type': 'application/json' });
  res.end(text);
});
async function test(otter) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const forge = 'http://127.0.0.1:' + server.address().port;
  const admin = client(forge, env.FORGE_ADMIN_KEY);
  const project = (await admin('/api/project', { name: 'isolated', language: 'python' })).id;
  const binding = secret();
  await admin('/api/orch-binding', { project, rev: 0, sha256: await digest(binding) });
  const user = client(forge, (await admin('/api/access', { project, role: 'member', name: 'sample' })).token);
  const hubToken = secret();
  let api = otter?.api,
    hub;
  if (!otter) {
    const daemon = launch('orch-daemon', ['--bind', '127.0.0.1:0', '--db', join(dir, 'hub.sqlite')], {
      ORCH_ADMIN_TOKEN: hubToken,
      ORCH_MASTER_SECRET: secret(),
    });
    const lines = createInterface({ input: daemon.stdout });
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
    hub = JSON.parse(line).addr;
    api = client(hub, hubToken);
  }
  const image = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', 'rust:1.98.0-bookworm'], {
    encoding: 'utf8',
  }).trim();
  const python = execFileSync('python', ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
  }).trim();
  const policies = [];
  const docker = execFileSync('python', ['-c', 'import shutil;print(shutil.which("docker"))'], {
    encoding: 'utf8',
  }).trim();
  for (let i = 0; i < (otter ? 1 : Number(process.env.E2E_UNITS || 1)); i++) {
    const workspace = otter ? 'build' : 'Judge',
      node = otter?.node ?? 'isolated-' + i,
      key = secret(),
      projects = otter?.projects ?? join(dir, 'projects' + i),
      dst = join(projects, workspace);
    mkdirSync(dst, { recursive: true });
    const profiles = { standard: image };
    const path = join(dir, 'private' + i + '.json');
    writeFileSync(path, JSON.stringify({ key, python, profiles, docker }), { mode: 0o600 });
    writeFileSync(join(dst, 'compute.path'), path);
    for (const f of ['engine.py', 'task.mjs', 'wire.mjs', 'calibrate.py'])
      copyFileSync(join(root, 'apps/orch-compute', f), join(dst, f));
    cpSync(join(base, 'evaluator'), join(dst, 'evaluator'), { recursive: true });
    if (!otter) {
      const { pairing_code } = await api('/v1/pairing/codes', { label: node, ttl_secs: 60 });
      const proc = launch('orch-node', [
        '--hub',
        hub,
        '--node-id',
        node,
        '--projects-root',
        projects,
        '--state-file',
        join(dir, 'state' + i + '.json'),
        '--scratch-dir',
        join(dir, 'scratch' + i),
        '--pair-code',
        '-',
      ]);
      proc.stdout.resume();
      proc.stdin.end(pairing_code + '\n');
    }
    policies.push({
      node,
      key,
      workspace,
      name: node,
      profiles,
      location: 'local',
      memoryMB: 512,
      nodeBinary: process.execPath,
      approveEvaluator: true,
    });
  }
  const receipts = [];
  const post = client(forge, binding, { 'X-Orch-Project': project });
  const c = controller(
    { policies },
    api,
    (x) => post('/api/orch', x),
    (e) => {
      receipts.push(e);
      console.log(JSON.stringify(e));
    },
  );
  for (let i = 0; i < 50; i++) {
    if (
      (await api('/v1/nodes')).filter((n) => n.online && policies.some((p) => p.node === n.node_id))
        .length === policies.length
    )
      break;
    await wait(200);
  }
  await c.tick();
  const units = (await admin('/api/workspace', { project, includeUnits: true })).units;
  assert.equal(units.length, policies.length, 'paired units');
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
  const files = { 'main.py': 'print(int(input()) * 2)\n# do_not_disclose' };
  for (const seed of [1, 2]) {
    const start = Date.now();
    const { id } = await user('/api/submit', { arena, language: 'python', files, params: { seed } });
    for (;;) {
      assert.ok(Date.now() - start < 60000, 'evaluation timed out');
      const { pending, running } = await c.tick();
      if (!pending && !running) break;
      await c.idle(300);
    }
    const report = await admin('/api/job', { id, poll: true });
    assert.equal(report.state, 'done', report.failure);
    assert.equal(report.details.length, 2);
    for (const detail of report.details) {
      const task = await api('/v1/tasks/' + detail.orchTask);
      assert.equal(task.state, 'succeeded');
      assert.ok(policies.some((p) => p.node === task.assigned_node_id));
      const log = JSON.stringify([task, await api('/v1/tasks/' + detail.orchTask + '/events')]);
      for (const marker of ['do_not_disclose', binding, hubToken, ...policies.map((p) => p.key)])
        assert.ok(!log.includes(marker));
    }
    assert.ok(JSON.stringify(await user('/api/board', { id: arena })).includes(id));
    console.log({
      seed,
      elapsedMs: Date.now() - start,
      queueMs: report.queueMs,
      nodes: report.execution.nodes,
    });
  }
  await c.drain();
  assert.ok(receipts.some((e) => e.hit));
  assert.ok(receipts.every((e) => e.status === 'ok'));
  assert.ok(receipts.every((e) => e.samples.length === 1 && e.samples[0].mode === 'run'));
  if (policies.length === 1) assert.equal(receipts.filter((e) => e.hit).length, 3);
  else
    assert.equal(
      new Set(
        await Promise.all(receipts.map(async (e) => (await api('/v1/tasks/' + e.task)).assigned_node_id)),
      ).size,
      2,
    );
  if (!otter && process.env.E2E_EXTRA === '1') {
    const { exerciseExtra } = await import('./orch-extra.js');
    await exerciseExtra({ policies, api, admin, user, project, post, base, units });
  }
}
export async function exercise(otter) {
  try {
    await test(otter);
  } finally {
    for (const child of children.reverse()) if (child.exitCode == null) child.kill();
    server.close();
    server.closeAllConnections();
    for (const fn of cleanup) fn();
  }
}
if (import.meta.main) await exercise();
