import { z } from 'zod';
import { digest, ensure } from './db.js';
import { key, label, lang, kinds, ident, pos, report } from './schema.js';
import { compatible, matchingProfile, material, record } from './evaluation.js';
import { recordHandoff } from './execution.js';
import { nextVerificationIndex, failVerification } from './verification-run.js';
import { fleet } from './units.js';
import { throttle } from './operations.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const dependencies = z.array(label).max(100);
const calibration = z.strictObject({
  environment: hash,
  workload: z.literal('sum_squares_v2'),
  measuredAt: pos,
  medianMs: z.number().positive(),
  madMs: z.number().nonnegative(),
  dependencies,
});
const unit = z.strictObject({
  id: key,
  name: label,
  heartbeat: pos,
  location: z.enum(['local', 'cloud']),
  status: z.enum(['idle', 'busy', 'offline', 'paused']),
  languages: z.array(lang).nonempty().max(3),
  types: z.array(z.enum(kinds)).nonempty().max(8),
  memoryMB: pos.max(4096),
  slots: pos.max(16).optional(),
  hourlyMicros: z.int().min(0).max(1e10).optional(),
  calibrations: z.record(ident, calibration).optional(),
  inventory: z.strictObject({
    environment: hash,
    segmented: z.boolean(),
    profiles: z.array(ident).nonempty().max(64),
    dependencies: z.record(ident, dependencies),
    recovering: z.boolean().optional(),
    startup: z
      .strictObject({ count: pos.max(3), averageMs: z.int().min(0).max(8000), delayed: z.boolean() })
      .optional(),
    pressure: z.enum(['cpu', 'memory', 'io']).optional(),
  }),
});
const point = z.strictObject({ job: key, index: z.int().min(0).max(4095), token: key });
const counter = z.number().nonnegative().max(1e12);
const message = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('probe') }),
  z.strictObject({
    op: z.literal('sync'),
    wake: z
      .string()
      .regex(/^orch_wake_[a-f0-9]{64}\.[a-f0-9-]{36}\.[\w-]{43}$/)
      .optional(),
    nodes: z.array(unit).max(128).optional(),
    cursor: hash.optional(),
  }),
  point.extend({
    op: z.literal('attach'),
    task: z.string().regex(/^task_[a-z0-9_-]{1,100}$/),
    dispatch: z.string().regex(/^[a-f0-9]{32}$/),
  }),
  point.extend({
    op: z.literal('begin'),
    rev: pos,
    node: key,
    carry: key.optional(),
    firstInfra: key.optional(),
    extra: z
      .array(point.omit({ job: true }))
      .min(1)
      .max(3)
      .optional(),
  }),
  point.extend({ op: z.literal('renew') }),
  point.extend({ op: z.literal('cancel') }),
  point.extend({
    op: z.literal('progress'),
    step: pos.max(127),
    state: z.string().max(65536),
    ms: counter,
    cpu: counter,
    memory: counter,
  }),
  point.extend({
    op: z.literal('complete'),
    report,
    task: z
      .string()
      .regex(/^task_[a-z0-9_-]{1,100}$/)
      .optional(),
  }),
]);

// Only a site administrator using a private bearer can change the binding.
// The controller keeps the raw secret. Never return or audit even its digest.
export async function manageBinding(req, db, actor, data) {
  ensure(
    actor.role === 'admin' &&
      actor.id === 'admin' &&
      req.headers.has('Authorization') &&
      !req.headers.has('Origin') &&
      !req.headers.has('Cookie'),
  );
  const { project, rev, sha256 } = z
    .union([
      z.strictObject({ project: key }),
      z.strictObject({ project: key, rev: z.int().nonnegative(), sha256: hash.nullable() }),
    ])
    .parse(data);
  await db.get('project', project);
  const [current] = await db.list('orch-binding', project);
  const binding = current ?? db.create('orch-binding', project, {}, 'orch-binding:' + project);
  if (rev !== undefined) {
    ensure(rev === binding.rev, '绑定已更新', 409);
    ensure(
      !sha256 || sha256 !== (await digest(req.headers.get('Authorization').slice(7))),
      '不能复用管理密钥',
      422,
    );
    const [view] = await db.list('orch', project);
    binding.sha256 = sha256;
    // Invalidate stale inventory in the same transaction as rotation/revocation.
    await db.save(
      binding,
      ...(view ? [{ ...view, seen: 0, nodes: [], leader: undefined, wake: undefined, leaderUntil: 0 }] : []),
    );
  }
  return { project, rev: binding.rev, enabled: !!binding.sha256 };
}

// A project-scoped service principal. No Hub secret, shell, host credentials or browser session.
export async function exchange(req, db, payload) {
  const scope = req.headers.get('X-Orch-Project');
  const row = await throttle(
    db,
    req,
    'orch',
    db.sql(
      "SELECT rev, json_extract(data,'$.sha256') AS expected FROM records WHERE changes()=1 AND kind='orch-binding' AND id=? AND scope=?",
      'orch-binding:' + scope,
      scope,
    ),
  );
  ensure(req.method === 'POST' && !req.headers.has('Origin') && !req.headers.has('Cookie'));
  const project = key.parse(scope);
  const auth = req.headers.get('Authorization') ?? '';
  ensure(
    /^Bearer [a-f0-9]{64}$/.test(auth) && row?.expected === (await digest(auth.slice(7))),
    'Orch 未授权',
    403,
  );
  const { leader, ...body } = z.looseObject({ leader: key.optional() }).parse(await payload(req));
  const input = message.parse(body);
  if (input.op === 'probe') return { project, enabled: true };
  if (!leader) ensure(!(await db.list('orch', project))[0]?.leader, '需要控制器身份', 409);
  db.fenceBinding(project, row.rev, input.op === 'sync' ? undefined : leader);
  if (['begin', 'complete'].includes(input.op)) db.audit({ id: 'orch' }, 'orch.' + input.op);
  for (let i = 0; ; i++) {
    try {
      return await apply(db, project, { ...input, leader });
    } catch (e) {
      if (i >= 3 || input.op === 'begin' || e.status !== 409 || e.message !== '状态已更新，请重新读取')
        throw e;
    }
  }
}

const active =
  "kind IN ('job','verification','experiment') AND json_extract(data,'$.state') IN ('queued','running')";
async function sync(db, scope, { nodes, leader, cursor, wake }, now) {
  if (wake) ensure(leader && nodes && wake.split('.')[1] === scope, '唤醒授权不匹配', 422);
  const [old] = await db.list('orch', scope);
  if (old?.leader !== leader)
    ensure(nodes && (!old?.leader || old.leaderUntil <= now), '已有活动控制器', 409);
  if (leader && !nodes) ensure(old?.leaderUntil > now, '控制器租期已结束', 409);
  if (nodes) {
    ensure(new Set(nodes.map((n) => n.id)).size === nodes.length, '重复单元', 422);
    ensure(
      nodes.every(
        (n) =>
          n.heartbeat <= now + 30000 &&
          Object.entries(n.calibrations ?? {}).every(
            ([profile, c]) =>
              n.inventory.profiles.includes(profile) &&
              c.environment === n.inventory.environment &&
              c.measuredAt <= now,
          ),
      ),
      '计算单元环境或时间无效',
      422,
    );
    await db.get('project', scope);
    await db.save({
      ...(old ?? db.create('orch', scope, {}, 'orch:' + scope)),
      seen: now,
      wake,
      nodes,
      leader,
      leaderUntil: leader ? now + 20000 : undefined,
    });
  }
  const roster = await fleet(db, scope, now);
  let next;
  if (leader) {
    const revisions = await db
      .sql(
        `SELECT id,rev,json_extract(data,'$.deadline') AS deadline FROM records WHERE scope=? AND ${active} ORDER BY created,id`,
        scope,
      )
      .all();
    next = await digest(
      JSON.stringify([revisions.results, roster.map((n) => [n.id, n.environment, n.status, n.rev])]),
    );
    if (cursor === next && !revisions.results.some((r) => r.deadline != null && r.deadline <= now))
      return { unchanged: true, now };
  }
  const rows = await db
    .sql(`SELECT * FROM records WHERE scope=? AND ${active} ORDER BY created,id`, scope)
    .all();
  const jobs = [];
  for (const row of rows.results) {
    const j = db.decode(row);
    if (j.deadline <= now) {
      j.state = 'cancelled';
      j.leases = {};
      await db.save(j);
      continue;
    }
    const {
      id,
      rev,
      created,
      kind,
      owner,
      arena,
      version,
      stage,
      state,
      language,
      requirements,
      total,
      leases,
      attempts,
      queueTurn,
      lastClaimedAt,
      tiers,
      wrong,
      stop,
      source,
    } = j;
    const parts = Object.fromEntries(
      Object.entries(j.parts).map(([i, { status, unitId, environment, retries }]) => [
        i,
        { status, unitId, environment, retries },
      ]),
    );
    jobs.push({
      id,
      rev,
      created,
      kind,
      scope,
      owner,
      arena,
      version,
      stage,
      state,
      language,
      requirements,
      total,
      leases,
      attempts,
      queueTurn,
      lastClaimedAt,
      tiers,
      wrong: !!wrong,
      stop,
      source,
      parts,
      allowed: roster
        .filter((n) => compatible(j, n) && matchingProfile(requirements, n.inventory))
        .map((n) => n.id),
    });
  }
  if (jobs.length && roster.some((n) => n.inventory.recovering)) {
    const history = await db
      .sql(
        `SELECT data FROM records WHERE scope=? AND kind='job' ORDER BY created DESC,id DESC LIMIT 20`,
        scope,
      )
      .all();
    const prior = history.results.map((r) => JSON.parse(r.data));
    for (const j of jobs) {
      const last = prior.find(
        (p) => p.state === 'done' && ['owner', 'version', 'stage', 'language'].every((k) => j[k] === p[k]),
      );
      j.quick = Object.entries(last?.parts ?? {})
        .filter(([, p]) => p.status === 'ok' && (p.turnaroundMs ?? p.ms) <= 10000)
        .map(([i]) => Number(i));
    }
  }
  return { jobs, now, cursor: next };
}

export async function apply(db, scope, a) {
  const now = Date.now();
  if (a.op === 'sync') return sync(db, scope, a, now);
  const row = await db
    .sql(`SELECT * FROM records WHERE scope=? AND id=? AND ${active}`, scope, a.job)
    .first();
  ensure(row, '任务已结束', 409);
  const j = db.decode(row),
    i = a.index,
    lease = j.leases[i];
  ensure(i < j.total && !j.parts[i] && !(j.deadline <= now), '测试点不可用', 409);
  if (a.op === 'begin') {
    ensure(
      j.rev === a.rev &&
        !(lease?.until > now) &&
        (j.kind !== 'verification' || nextVerificationIndex(j, now) === i),
      '任务已更新',
      409,
    );
    if (j.attempts[i] >= 3) {
      if (j.kind === 'verification') failVerification(j, i, 'infra');
      else Object.assign(j, { state: 'failed', failure: 'infra', leases: {} });
      await db.save(j);
      return { exhausted: true };
    }
    const n = (await fleet(db, scope)).find((n) => n.id === a.node);
    ensure(
      n?.status === 'idle' &&
        (!n.lease || ![j.requirements.policy, j.requirements.type].includes('benchmark')) &&
        compatible(j, n) &&
        matchingProfile(j.requirements, n.inventory),
      '单元不可用',
      409,
    );
    const extra = a.extra ?? [];
    if (extra.length) {
      ensure(
        a.leader &&
          !a.carry &&
          j.kind === 'job' &&
          j.requirements.type === 'standard' &&
          j.requirements.policy !== 'benchmark' &&
          (j.requirements.steps ?? 1) === 1 &&
          extra.length + 1 + (n.lease?.count ?? 0) <= (n.slots ?? 1) &&
          new Set([i, ...extra.map((x) => x.index)]).size === extra.length + 1 &&
          new Set([a.token, ...extra.map((x) => x.token)]).size === extra.length + 1 &&
          extra.every(
            (x) => x.index < j.total && !j.parts[x.index] && !j.attempts[x.index] && !j.leases[x.index],
          ),
        '批量领取冲突',
        409,
      );
    }
    const [data, ...others] = await Promise.all([a, ...extra].map((x) => material(db, j, x.index))),
      started = Date.now(),
      leaseSeconds = n.location === 'local' ? 45 : 90;
    const until = Math.min(j.deadline ?? Infinity, started + leaseSeconds * 1000);
    ensure(until > started, '已到期', 409);
    if (lease && j.kind !== 'verification') recordHandoff(j, lease, n.id);
    j.leases[i] = {
      unitId: n.id,
      environment: n.environment,
      started,
      until,
      token: a.token,
      leaseSeconds,
      firstInfra: a.firstInfra,
    };
    if (j.state === 'queued') j.queueMs = Math.max(0, started - j.created);
    delete j.queueTurn;
    j.lastClaimedAt = started;
    if (j.watch) j.watch.since ??= started;
    j.attempts[i] = (j.attempts[i] || 0) + 1;
    for (const x of extra) {
      j.leases[x.index] = { ...j.leases[i], token: x.token, firstInfra: undefined };
      j.attempts[x.index] = 1;
    }
    j.state = 'running';
    const carry = [];
    if (a.carry) {
      const next = await db.get('job', a.carry);
      ensure(
        next.scope === scope && next.owner === j.owner && next.state === 'queued' && next.id !== j.id,
        '轮转已变化',
        409,
      );
      next.queueTurn = started;
      carry.push(next);
    }
    // Serialize concurrent claims across different jobs against the capacity we inspected.
    const [view] = await db.list('orch', scope);
    ensure(view?.rev === n.rev, '单元已更新', 409);
    await db.save(j, ...carry, view);
    return {
      ...data,
      leaseSeconds,
      until,
      claim: {
        rev: j.rev,
        lease: j.leases[i],
        carryRev: carry[0]?.rev,
        batch: others.map((item, x) => ({
          test: item.test,
          index: extra[x].index,
          lease: j.leases[extra[x].index],
        })),
      },
    };
  }
  ensure(lease?.token === a.token && lease.until > now, '派发已失效', 409);
  if (a.op === 'attach') {
    ensure(!lease.task || (lease.task === a.task && lease.dispatch === a.dispatch), '回执已绑定', 409);
    Object.assign(lease, { task: a.task, dispatch: a.dispatch });
    await db.save(j);
    return { attached: true };
  }
  if (a.op === 'cancel') {
    j.state = 'cancelled';
    j.leases = {};
    await db.save(j);
    return { state: j.state };
  }
  if (a.op === 'renew') {
    lease.until = Math.min(j.deadline ?? Infinity, now + lease.leaseSeconds * 1000);
    await db.save(j);
    return { until: lease.until };
  }
  if (a.op === 'progress') {
    const { step, state, ms, cpu, memory } = a,
      prev = j.checks?.[i];
    ensure(
      j.requirements.steps > step &&
        step === (prev?.step || 0) + 1 &&
        ms < j.requirements.timeMs &&
        (!prev || ['ms', 'cpu', 'memory'].every((k) => a[k] >= prev[k])),
      '检查点序号或计量无效',
      422,
    );
    j.checks ??= {};
    j.checks[i] = { step, ms, cpu, memory, hash: await db.put({ step, state, ms, cpu, memory }) };
    lease.step = step;
    if (j.watch) j.watch.since = now;
    ensure(lease.until > Date.now(), '派发已失效', 409);
    await db.save(j);
    return { step };
  }
  ensure(a.op === 'complete' && (a.task || a.report.status === 'infra'), '缺少 Orch 回执', 422);
  ensure(!lease.task || lease.task === a.task || (!a.task && a.report.status === 'infra'), '回执不匹配', 409);
  return record(db, j, a, lease);
}
