import { ensure, secret } from './db.js';
import { summarize } from './score.js';
import { report, key, label, ident } from './schema.js';
import { z } from 'zod';
import { materialize } from './datasets.js';
import { fleet, scopes } from './fleet.js';
export function casesFor(p, stage) {
  return p.cases.filter((c) =>
    ({ dev: ['sample', 'dev'], official: ['official'], final: ['final', 'general'] })[stage].includes(c.tier),
  );
}
export function makeJob(db, arena, v, user, src, hash, p) {
  const cases = casesFor(p, src.stage);
  ensure(cases.length, '缺少对应测试集', 422);
  if (src.stage === 'final')
    ensure(
      ['final', 'general'].every((t) => cases.some((c) => c.tier === t)),
      '终测及泛化集均为必需',
      422,
    );
  return db.create('job', arena.scope, {
    arena: arena.id,
    version: v.id,
    owner: user.id,
    name: user.name,
    source: hash,
    language: src.language,
    parents: src.parents,
    note: src.note,
    params: src.params,
    stage: src.stage,
    state: 'queued',
    total: cases.length,
    parts: {},
    leases: {},
    attempts: {},
    requirements: { ...v.requirements, steps: p.steps || 1, timeMs: p.timeMs },
  });
}
export function compatible(job, node) {
  const r = job.requirements;
  return (
    !node.revoked &&
    node.role === 'runner' &&
    !node.paused &&
    scopes(node).includes(job.scope) &&
    node.languages.includes(job.language) &&
    node.types.includes(r.type) &&
    node.profiles.includes(r.profile) &&
    node.memoryMB >= r.memoryMB &&
    (!r.node || r.node === node.id) &&
    (!['local', 'cloud'].includes(r.policy) || node.location === r.policy) &&
    node.trusted &&
    (!(r.type === 'benchmark' || r.policy === 'benchmark') ||
      (node.calibrated && !!r.baseline && validCalibration(node.calibrations?.[r.profile], r.baseline)))
  );
}
const live = (j, i, now) => j.leases[i]?.until > now;
const active = (j) => ['queued', 'running'].includes(j.state);
const claim = z.strictObject({
  segmented: z.boolean().default(false),
  environment: label,
  profiles: z.array(ident).nonempty().max(64),
  dependencies: z.record(ident, z.array(label).max(100)).default({}),
});
const measurement = claim.extend({
  profile: ident,
  workload: z.literal('sum_squares_v2'),
  environment: z.string().regex(/^[0-9a-f]{64}$/),
  samples: z.array(z.number().positive().max(15000)).length(7),
});
export function validCalibration(current, reference = current) {
  return (
    !!current &&
    !!reference &&
    current.workload === reference.workload &&
    current.environment === reference.environment &&
    current.measuredAt > Date.now() - 86400000 &&
    current.madMs <= current.medianMs * 0.15 &&
    Math.abs(current.medianMs - reference.medianMs) <= reference.medianMs * 0.25
  );
}
export function matchingProfile(req, hello) {
  const installed = hello.dependencies[req.profile] || [];
  const expected = req.dependencies || [];
  return (
    (!req.baseline || req.baseline.environment === hello.environment) &&
    (!(req.steps > 1) || hello.segmented) &&
    hello.profiles.includes(req.profile) &&
    installed.length === expected.length &&
    expected.every((dep) => installed.includes(dep))
  );
}
const token = z.strictObject({ job: key, index: z.int().nonnegative(), token: z.string().length(64) });
const counter = z.number().nonnegative().max(1e12);
const checkpoint = token.extend({
  step: z.int().positive().max(127),
  state: z.string().max(65536),
  ms: counter,
  cpu: counter,
  memory: counter,
});
export async function runner(db, u, op, input) {
  for (let n = 0; ; n++) {
    try {
      return await execute(db, u, op, input);
    } catch (e) {
      if (n >= 3 || op === 'claim' || e.status !== 409 || e.message !== '状态已更新，请重新读取') throw e;
    }
  }
}
async function execute(db, u, op, input) {
  ensure(u.role === 'runner');
  const now = Date.now();
  if (op === 'calibrate') {
    const data = measurement.parse(input);
    ensure(
      u.trusted && u.calibrated && u.profiles.includes(data.profile) && data.profiles.includes(data.profile),
    );
    const median = (values) => [...values].sort((a, b) => a - b)[3];
    const medianMs = median(data.samples),
      madMs = median(data.samples.map((x) => Math.abs(x - medianMs)));
    const record = {
      environment: data.environment,
      profile: data.profile,
      measuredAt: now,
      medianMs,
      madMs,
      workload: data.workload,
      samples: data.samples,
      dependencies: data.dependencies[data.profile] || [],
    };
    u.calibrations ??= {};
    u.calibrations[data.profile] = record;
    await db.save(u);
    return { ...record, stable: validCalibration(record) };
  }
  if (op === 'claim') {
    const hello = claim.parse(input);
    if (u.paused || !u.trusted) return null;
    const jobs = (
      await db
        .sql(
          "SELECT * FROM records WHERE scope IN (SELECT value FROM json_each(?)) AND kind='job' AND json_extract(data,'$.state') IN ('queued','running') ORDER BY created,id",
          JSON.stringify(scopes(u)),
        )
        .all()
    ).results.map(db.decode);
    const rosters = new Map();
    const here = { ...u, seen: now, environment: hello.environment, inventory: hello };
    const busy = (n) =>
      jobs.some((j) => Object.values(j.leases).some((l) => l.until > now && l.runner === n.id));
    if (busy(u)) return null;
    for (const j of jobs) {
      if (!compatible(j, u) || !matchingProfile(j.requirements, hello)) continue;
      const preferred = { preferCloud: 'cloud', preferLocal: 'local' }[j.requirements.policy];
      if (preferred && preferred !== u.location && now - j.created < 30000 && !rosters.has(j.scope))
        rosters.set(j.scope, await fleet(db, j.scope, now));
      if (
        preferred &&
        preferred !== u.location &&
        now - j.created < 30000 &&
        rosters
          .get(j.scope)
          .some(
            (n) =>
              compatible(j, n) &&
              n.inventory &&
              matchingProfile(j.requirements, n.inventory) &&
              n.location === preferred &&
              n.seen > now - 30000 &&
              !n.busy,
          )
      )
        continue;
      const index = Array.from({ length: j.total }, (_, i) => i).find((i) => !j.parts[i] && !live(j, i, now));
      if (index === undefined) continue;
      if ((j.attempts[index] || 0) >= 3) {
        j.state = 'failed';
        j.failure = 'infra';
        j.leases = {};
        await db.save(j);
        continue;
      }
      const v = await db.get('version', j.version),
        [p, source] = await Promise.all([db.read(v.hash), db.read(j.source)]);
      const test = await materialize(db, casesFor(p, j.stage)[index]);
      const resume = j.checks?.[index] ? await db.read(j.checks[index].hash) : undefined;
      delete p.cases;
      delete p.shards;
      const lease = {
        runner: u.id,
        token: secret(),
        until: Date.now() + 90000,
        environment: hello.environment,
      };
      j.leases[index] = lease;
      j.attempts[index] = (j.attempts[index] || 0) + 1;
      j.state = 'running';
      await db.save(j, here);
      return {
        job: j.id,
        index,
        token: lease.token,
        problem: p,
        test,
        resume,
        source,
        sourceHash: j.source,
        stage: j.stage,
      };
    }
    if (!u.seen || now - u.seen > 15000) await db.save(here);
    return null;
  }
  const a = (op === 'result' ? token.extend({ report }) : op === 'checkpoint' ? checkpoint : token).parse(
    input,
  );
  const j = await db.get('job', a.job),
    lease = j.leases[a.index];
  ensure(
    active(j) &&
      scopes(u).includes(j.scope) &&
      lease?.runner === u.id &&
      lease.token === a.token &&
      lease.until > now,
    '租约已失效',
    409,
  );
  if (op === 'heartbeat') {
    lease.until = now + 90000;
    await db.save(j);
    return { until: lease.until };
  }
  const prev = j.checks?.[a.index];
  const monotone = (stats) => !prev || ['ms', 'memory', 'cpu'].every((k) => stats[k] >= prev[k]);
  if (op === 'checkpoint') {
    const { step, state, ms, cpu, memory } = a;
    ensure(
      j.requirements.steps > step &&
        step === (prev?.step || 0) + 1 &&
        ms < j.requirements.timeMs &&
        monotone(a),
      '检查点序号或计量无效',
      422,
    );
    j.checks ??= {};
    j.checks[a.index] = { step, ms, cpu, memory, hash: await db.put({ step, state, ms, cpu, memory }) };
    await db.save(j);
    return { step };
  }
  ensure(op === 'result', '未知节点操作', 404);
  delete j.leases[a.index];
  const r = a.report;
  if (r.status === 'infra' && j.attempts[a.index] < 3) {
    await db.save(j);
    return { retry: true };
  }
  if (r.status === 'ok' && j.requirements.steps > 1)
    ensure(monotone(r) && r.ms <= j.requirements.timeMs, '用例计量无效', 422);
  if (prev) delete j.checks[a.index];
  const { diagnostic, ...small } = r;
  j.parts[a.index] = { ...small, detail: await db.put(r), runner: u.id, environment: lease.environment };
  if (r.status !== 'ok') {
    j.state = 'failed';
    j.failure = r.status;
    j.leases = {};
  } else if (Object.keys(j.parts).length === j.total) {
    const v = await db.get('version', j.version),
      p = await db.read(v.hash),
      cases = casesFor(p, j.stage);
    const summary = summarize(
      cases,
      cases.map((_, i) => j.parts[i]),
      p.objectives,
    );
    Object.assign(j, summary, { state: 'done', finished: now });
    if (j.stage === 'final')
      j.validation = Object.fromEntries(
        ['final', 'general'].map((t) => [
          t,
          summarize(
            cases.filter((c) => c.tier === t),
            cases.flatMap((c, i) => (c.tier === t ? [j.parts[i]] : [])),
            p.objectives,
          ).scores,
        ]),
      );
  }
  await db.save(j);
  return { state: j.state };
}
export function visibleJob(j, u) {
  const { leases, parts, attempts, requirements, source, groups, validation, checks, ...out } = j;
  const admin = u.role === 'admin';
  if (admin || j.stage === 'dev' || (requirements.feedback === 'group' && j.stage === 'official'))
    out.groups = groups;
  if (admin) out.validation = validation;
  return { ...out, completed: parts ? Object.keys(parts).length : j.completed };
}
