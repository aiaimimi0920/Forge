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
import { warmup } from '../../Orchestrator/apps/orch-compute/preflight.mjs';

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
  const policies = [],
    processes = new Map();
  const slots = Number(process.env.E2E_SLOTS || 1),
    points = Number(process.env.E2E_POINTS || 2);
  const docker = execFileSync('python', ['-c', 'import shutil;print(shutil.which("docker"))'], {
    encoding: 'utf8',
  }).trim();
  for (let i = 0; i < (otter ? (otter.remote ? 2 : 1) : Number(process.env.E2E_UNITS || 1)); i++) {
    const workspace = otter ? 'build' : 'Judge',
      node = (i === 1 ? otter?.remote?.node : otter?.node) ?? 'isolated-' + i,
      key = secret(),
      projects = (i === 0 && otter?.projects) || join(dir, 'projects' + i),
      dst = join(projects, workspace);
    mkdirSync(dst, { recursive: true });
    const profiles = { standard: image };
    const path = join(dir, 'private' + i + '.json');
    writeFileSync(
      path,
      JSON.stringify({
        key,
        python,
        profiles,
        docker,
        dataOrigin: otter?.origin,
        sandboxPool: Number(process.env.E2E_POOL || 0),
      }),
      {
        mode: 0o600,
      },
    );
    writeFileSync(join(dst, 'compute.path'), path);
    if (Number(process.env.E2E_POOL))
      cleanup.push(() =>
        execFileSync(
          'python',
          [
            '-B',
            '-c',
            'from evaluator.verify import pin_local_engine; from evaluator.sandbox import SandboxPool; import sys; pin_local_engine(); SandboxPool(sys.argv[1],0).drain()',
            path + '.pool.sqlite',
          ],
          { cwd: base, windowsHide: true },
        ),
      );
    for (const f of ['engine.py', 'task.mjs', 'wire.mjs', 'calibrate.py'])
      copyFileSync(join(root, 'apps/orch-compute', f), join(dst, f));
    cpSync(join(base, 'evaluator'), join(dst, 'evaluator'), { recursive: true });
    if (!otter) {
      writeFileSync(join(dst, 'compute.slots'), JSON.stringify({ slots, binary: process.execPath }));
      const { pairing_code } = await api('/v1/pairing/codes', { label: node, ttl_secs: 60 });
      const supervised = process.env.E2E_SUPERVISED === '1';
      const nodeArgs = [
        '--evaluator',
        supervised ? 'supervised' : 'only',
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
      ];
      const pair = launch('orch-node', [...nodeArgs, '--pair-code', '-']);
      pair.stdout.resume();
      pair.stdin.end(pairing_code + '\n');
      if (supervised) {
        const [status] = await once(pair, 'close', { signal: AbortSignal.timeout(30000) });
        assert.equal(status, 0, 'supervised pairing');
        const owner = launch('orch-node', nodeArgs);
        owner.stdout.resume();
        processes.set(node, owner);
      } else processes.set(node, pair);
    }
    policies.push({
      node,
      key,
      workspace,
      name: node,
      profiles,
      location: 'local',
      memoryMB: 512,
      slots,
      nodeBinary: i === 1 && otter?.remote ? await otter.remote.prepare(key, image) : process.execPath,
      approveEvaluator: true,
    });
  }
  const receipts = [];
  if (otter?.authorize) api = await otter.authorize(project, policies, { forge, binding, dir });
  const post = client(forge, binding, { 'X-Orch-Project': project });
  assert.deepEqual(await post('/api/orch', { op: 'probe' }), { project, enabled: true });
  // Inject only at the trusted material boundary; keep public draft size limits intact.
  const bulk = otter?.large ? randomBytes(10 * 1024 * 1024).toString('base64') : null;
  const checksum = bulk ? await digest(bulk) : null;
  let transferred = false,
    batches = 0;
  const leader = crypto.randomUUID();
  const restart = !otter && process.env.E2E_RESTART === '1';
  let recovered;
  if (restart) {
    const file = join(dir, 'restart.json');
    writeFileSync(file, JSON.stringify({ hub, hubToken, project, forge, binding, policies }), {
      flag: 'wx',
      mode: 0o600,
    });
    const child = spawn(process.execPath, [join(root, 'apps/orch-compute/controller.js'), file], {
      windowsHide: true,
      stdio: 'ignore',
    });
    children.push(child);
    for (let i = 0; i < 100; i++) {
      if ((await admin('/api/workspace', { project, includeUnits: true })).units.length) break;
      await wait(150);
    }
    const draft = await admin('/api/draft', {
      project,
      problem: {
        code: 'Resume',
        title: 'Resume',
        statement: 'Resume',
        type: 'standard',
        cases: [{ tier: 'official', input: '1', expected: '2' }],
      },
    });
    const v = await admin('/api/publish', { id: draft.id, rev: draft.rev });
    const arena = await admin('/api/arena', { version: v.id, title: 'Resume' });
    const { id } = await user('/api/submit', {
      arena: arena.id,
      language: 'python',
      files: { 'main.py': 'print(2)' },
    });
    const end = Date.now() + 30000;
    let target;
    while (!target) {
      assert.ok(Date.now() < end, 'controller did not approve');
      target = (await api('/v1/tasks')).find((t) => ['running', 'succeeded'].includes(t.state));
      if (!target) await wait(50);
    }
    const exit = once(child, 'exit');
    child.kill();
    await exit;
    await assert.rejects(post('/api/orch', { op: 'sync', leader, nodes: [] }), { status: 409 });
    recovered = { id, task: target.task_id };
  }
  const c = controller(
    { policies, leader },
    api,
    async (x) => {
      const response = await post('/api/orch', x);
      if (response.claim?.batch?.length) batches++;
      if (bulk && x.op === 'begin' && x.index === 0 && response.test) {
        response.test.input += '\n' + bulk;
        transferred = true;
      }
      return response;
    },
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
  if (recovered) {
    const deadline = Date.now() + 45000;
    for (;;) {
      assert.ok(Date.now() < deadline, 'controller takeover timed out');
      try {
        const { pending, running } = await c.tick();
        if (!pending && !running) break;
      } catch (e) {
        if (e.status !== 409) throw e;
      }
      await c.idle(1000);
    }
    const report = await admin('/api/job', { id: recovered.id, poll: true });
    assert.equal(report.state, 'done');
    assert.equal(report.details[0].orchTask, recovered.task);
    assert.equal((await api('/v1/tasks')).length, 1);
    assert.equal(receipts.length, 1);
    receipts.length = 0;
    console.log('PASS killed controller, fenced standby, resumed original task once', recovered.task);
  }
  await c.tick();
  const units = (await admin('/api/workspace', { project, includeUnits: true })).units;
  assert.equal(units.length, policies.length, 'paired units');
  if (slots > 1)
    console.log(
      'initial capacity',
      units.map((u) => ({ slots: u.slots, pressure: u.inventory.pressure })),
    );
  if (process.env.E2E_WARMUP === '1') {
    const checks = [];
    await warmup(
      api,
      project,
      policies.map((p) => ({ ...p, trustGroup: 'fixture' })),
      (r) => checks.push(r),
    );
    assert.equal(checks.length, 6 * policies.length);
    if (policies.length > 1)
      assert.ok(checks.some((r) => r.peer && r.language === 'cpp' && r.node === policies[1].node));
    console.log('PASS warmup / cross-node build reuse', checks.length, checks.filter((r) => r.peer).length);
  }
  const draft = await admin('/api/draft', {
    project,
    problem: {
      code: 'Double',
      title: 'Double',
      type: 'standard',
      statement: 'Double',
      ...(bulk ? { timeMs: 10000 } : {}),
      languages: ['python'],
      cases: Array.from({ length: points }, (_, i) => 7 + 8 * i).map((n) => ({
        tier: 'official',
        input: String(n),
        expected: String(n * 2),
      })),
    },
  });
  const version = await admin('/api/publish', { id: draft.id, rev: draft.rev });
  const arena = (await admin('/api/arena', { version: version.id, title: 'isolated' })).id;
  const files = {
    'main.py':
      (bulk
        ? `import hashlib,sys\nn=int(input())\nif n==7: assert hashlib.sha256(sys.stdin.readline().strip().encode()).hexdigest()=='${checksum}'\nprint(n*2)`
        : 'print(int(input()) * 2)') + '\n# do_not_disclose',
  };
  let peak = 0,
    overlap = false;
  for (const seed of points > 2 ? [1] : [1, 2]) {
    const start = Date.now();
    const { id } = await user('/api/submit', { arena, language: 'python', files, params: { seed } });
    for (;;) {
      assert.ok(Date.now() - start < Math.max(120000, points * 15000), 'evaluation timed out');
      const { pending, running } = await c.tick();
      peak = Math.max(peak, running);
      if (running > 1 && !overlap)
        overlap = (await api('/v1/nodes')).some((n) => n.metrics.active_tasks >= 2);
      if (!pending && !running) break;
      await c.idle(300);
    }
    const report = await admin('/api/job', { id, poll: true });
    assert.equal(report.state, 'done', report.failure);
    while (report.next != null) {
      assert.equal(report.next, report.details.length);
      const page = await admin('/api/job', { id, offset: report.next });
      assert.ok(page.details.length > 0);
      report.details.push(...page.details);
      report.next = page.next;
    }
    assert.equal(new Set(report.details.map((d) => d.index)).size, points);
    assert.equal(report.details.length, points);
    assert.equal(new Set(report.details.map((d) => d.orchTask)).size, points);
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
      points,
      peak,
      overlap,
      batches,
      elapsedMs: Date.now() - start,
      queueMs: report.queueMs,
      nodes: report.execution.nodes,
    });
  }
  await c.drain();
  const successful = receipts.filter((e) => e.status === 'ok');
  assert.equal(successful.length, points > 2 ? points : 4);
  if (bulk) {
    assert.ok(transferred && successful.every((r) => r.blocks === 1));
    console.log('PASS 10 MiB random input verified inside sandbox, one task per attempt');
  }
  assert.ok(successful.some((e) => e.hit));
  assert.ok(successful.every((e) => e.samples.length === 1 && e.samples[0].mode === 'run'));
  if (slots > 1 && policies.length === 1) assert.ok(peak > 1 && overlap, 'parallel evaluation');
  if (slots > 1 && policies.length === 1 && points > 2) assert.ok(batches > 0, 'atomic reservation');
  if (policies.length === 1 && slots === 1 && points === 2)
    assert.equal(successful.filter((e) => e.hit).length, 3);
  if (policies.length > 1)
    assert.equal(
      new Set(
        await Promise.all(successful.map(async (e) => (await api('/v1/tasks/' + e.task)).assigned_node_id)),
      ).size,
      2,
    );
  if (!otter && process.env.E2E_EXTRA === '1') {
    const { exerciseExtra } = await import('./orch-extra.js');
    await exerciseExtra({ policies, api, admin, user, project, post, base, units, leader });
  }
  if (!otter && process.env.E2E_DISCONNECT === '1') {
    assert.equal(processes.size, 2);
    const { id } = await user('/api/submit', {
      arena,
      language: 'python',
      files: { 'main.py': 'import time\ntime.sleep(1)\nprint(int(input())*2)' },
      params: { seed: 3 },
    });
    const deadline = Date.now() + 90000;
    let lost;
    for (;;) {
      assert.ok(Date.now() < deadline, 'takeover timeout');
      const { pending, running } = await c.tick();
      if (!lost) {
        lost = (await api('/v1/tasks')).find((t) => t.state === 'running');
        if (lost) {
          const node = processes.get(lost.assigned_node_id),
            exit = once(node, 'exit');
          node.kill();
          await exit;
        }
      }
      if (!pending && !running) break;
      await c.idle(150);
    }
    const result = await admin('/api/job', { id, poll: true });
    assert.ok(lost);
    assert.equal(result.state, 'done');
    assert.equal(result.details.length, points);
    assert.equal(new Set(result.details.map((d) => d.index)).size, points);
    for (const d of result.details) {
      assert.notEqual(d.orchTask, lost.task_id);
      assert.notEqual((await api('/v1/tasks/' + d.orchTask)).assigned_node_id, lost.assigned_node_id);
    }
    assert.equal(receipts.filter((e) => e.job === id && e.status === 'ok').length, points);
    console.log(
      'PASS real orch-node disconnection, surviving node completed all unique points',
      lost.task_id,
    );
  }
  if (!otter && process.env.E2E_SUPERVISED === '1') {
    for (const owner of processes.values()) {
      if (owner.killed) continue; // intentional disconnect fixture
      const closed = once(owner, 'close', { signal: AbortSignal.timeout(15000) });
      owner.stdin.end();
      assert.equal((await closed)[0], 0, 'supervised evaluator shutdown');
    }
    console.log('PASS supervised pairing, restart, evaluation and owner EOF');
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
