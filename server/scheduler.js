import { ensure, secret } from './db.js';
import { summarize } from './score.js';
import { report, key, label, ident } from './schema.js';
import { z } from 'zod';
import { materialize } from './datasets.js';
import { fleet, scopes } from './fleet.js';
import {
  verificationCase,
  recordVerification,
  failVerification,
  nextVerificationIndex,
  runningPoints,
  testingWrong,
} from './verification-run.js';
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
    node.languages.includes(
      job.kind === 'verification' && testingWrong(job) ? job.wrongLanguage : job.language,
    ) &&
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
const shortSeconds = 45,
  defaultSeconds = 90;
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
// A hint only: use a bounded history of this submitter's matching tests, never
// return another submission's timings or let them change the score or limits.
async function quickCase(db, job, now) {
  if (job.total < 2) return undefined;
  const rows = await db
    .sql(
      `WITH recent AS (
       SELECT data,created,id FROM records WHERE kind='job' AND scope=? ORDER BY created DESC,id DESC LIMIT 20
     ), previous AS (
       SELECT data FROM recent WHERE json_extract(data,'$.state')='done'
         AND json_extract(data,'$.version')=? AND json_extract(data,'$.stage')=?
         AND json_extract(data,'$.owner')=? AND json_extract(data,'$.language')=?
       ORDER BY created DESC,id DESC LIMIT 1
     ) SELECT CAST(p.key AS INTEGER) AS idx FROM previous, json_each(previous.data,'$.parts') p
       WHERE json_extract(p.value,'$.status')='ok'
         AND coalesce(json_extract(p.value,'$.turnaroundMs'),json_extract(p.value,'$.ms')) BETWEEN 0 AND 10000
       ORDER BY idx`,
      job.scope,
      job.version,
      job.stage,
      job.owner,
      job.language,
    )
    .all();
  return rows.results.find(
    ({ idx }) => idx >= 0 && idx < job.total && !job.attempts[idx] && !job.parts[idx] && !live(job, idx, now),
  )?.idx;
}

export async function runner(db, u, op, input, shortLease = false, linkRecovering = false) {
  const recovering = shortLease && u.location === 'local' && linkRecovering;
  // Only immutable blobs survive a rolled-back write, never the queue or lease state.
  const blobs = new Map();
  const read = (hash) => {
    if (!blobs.has(hash)) blobs.set(hash, db.read(hash));
    return blobs.get(hash);
  };
  let detail;
  const putReport = (value) => (detail ??= db.put(value));
  for (let n = 0; ; n++) {
    try {
      return await execute(db, u, op, input, { shortLease, recovering, read, putReport });
    } catch (e) {
      if (n >= 3 || e.status !== 409 || e.message !== '状态已更新，请重新读取') throw e;
      // Never re-authorize a stale claim after a rotation, pause or share withdrawal.
      if (op === 'claim' && (await db.get('identity', u.id)).rev !== u.rev) throw e;
    }
  }
}
async function execute(db, u, op, input, { shortLease, recovering, read, putReport }) {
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
          `WITH projects AS (SELECT value FROM json_each(?))
           SELECT * FROM records WHERE scope IN projects AND kind='job' AND json_extract(data,'$.state') IN ('queued','running')
           UNION ALL
           SELECT * FROM records WHERE scope IN projects AND kind='verification' AND json_extract(data,'$.state') IN ('queued','running')
           ORDER BY created,id`,
          JSON.stringify(scopes(u)),
        )
        .all()
    ).results.map(db.decode);
    const rosters = new Map();
    const hasAlternative = async (job, location, healthyOnly = false) => {
      if (!rosters.has(job.scope)) rosters.set(job.scope, await fleet(db, job.scope, now));
      return rosters
        .get(job.scope)
        .some(
          (n) =>
            n.id !== u.id &&
            n.status === 'idle' &&
            (!location || n.location === location) &&
            compatible(job, n) &&
            n.inventory &&
            (!healthyOnly || !n.inventory.recovering) &&
            matchingProfile(job.requirements, n.inventory),
        );
    };
    const here = {
      ...u,
      seen: now,
      environment: hello.environment,
      inventory: recovering ? { ...hello, recovering: true } : hello,
    };
    const busy = (n) =>
      jobs.some((j) => Object.values(j.leases).some((l) => l.until > now && l.runner === n.id));
    if (busy(u)) return null;
    // Keep FIFO for the first slot; additional verification slots yield to
    // eligible contest work instead of monopolizing a small local fleet.
    const extra = (j) => Number(j.kind === 'verification' && runningPoints(j, now) > 0);
    jobs.sort((a, b) => extra(a) - extra(b));
    for (const j of jobs) {
      const verifying = j.kind === 'verification';
      if (!compatible(j, u) || !matchingProfile(j.requirements, hello)) continue;
      const preferred =
        now - j.created < 30000
          ? { preferCloud: 'cloud', preferLocal: 'local' }[j.requirements.policy]
          : null;
      if (preferred && preferred !== u.location && (await hasAlternative(j, preferred))) continue;
      let index = verifying
        ? nextVerificationIndex(j, now)
        : Array.from({ length: j.total }, (_, i) => i).find((i) => !j.parts[i] && !live(j, i, now));
      if (index === undefined) continue;
      const r = j.requirements;
      if (
        recovering &&
        !j.attempts[index] &&
        r.timeMs > shortSeconds * 1000 &&
        !r.node &&
        r.policy !== 'benchmark' &&
        r.type !== 'benchmark'
      ) {
        // When the healthy slots are already occupied, one successful case is
        // enough of a link check. Don't serialize every quick case ahead of a long one.
        const canYield = now - j.created < 12000 && (await hasAlternative(j, preferred, true));
        if (canYield || !Object.values(j.parts).some((part) => part.runner === u.id)) {
          const quick = await quickCase(db, j, now);
          if (quick !== undefined) index = quick;
          else if (canYield) continue;
        }
      }
      if ((j.attempts[index] || 0) >= 3) {
        if (verifying) failVerification(j, index, 'infra');
        else {
          j.state = 'failed';
          j.failure = 'infra';
          j.leases = {};
        }
        await db.save(j);
        continue;
      }
      // Give another ready runner one poll cycle before the failed owner consumes a retry.
      const previous = j.leases[index];
      if (previous?.runner === u.id && now - previous.until < 12000 && (await hasAlternative(j, preferred)))
        continue;
      const v = verifying ? j : await db.get('version', j.version),
        sourceHash = verifying && index >= j.tiers.length ? j.wrong : j.source,
        [p, source] = await Promise.all([read(v.hash), read(sourceHash)]);
      const test = await materialize(
        db,
        verifying ? verificationCase(p, index) : casesFor(p, j.stage)[index],
      );
      const resume = j.checks?.[index] ? await db.read(j.checks[index].hash) : undefined;
      const { cases, shards, ...problem } = p;
      const started = Date.now();
      const fast = shortLease && u.location === 'local';
      here.seen = started;
      const lease = {
        runner: u.id,
        token: secret(),
        started,
        ...(fast ? { leaseSeconds: shortSeconds } : {}),
        until: started + (fast ? shortSeconds : defaultSeconds) * 1000,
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
        ...(fast ? { leaseSeconds: lease.leaseSeconds } : {}),
        problem,
        test,
        resume,
        source,
        sourceHash,
        stage: j.stage,
      };
    }
    if (!u.seen || now - u.seen > 15000 || !!u.inventory?.recovering !== recovering) await db.save(here);
    return null;
  }
  const a = (op === 'result' ? token.extend({ report }) : op === 'checkpoint' ? checkpoint : token).parse(
    input,
  );
  const work = await db
    .sql("SELECT * FROM records WHERE id=? AND kind IN ('job','verification')", a.job)
    .first();
  ensure(work, '记录不存在', 404);
  const j = db.decode(work),
    lease = j.leases[a.index];
  ensure(
    active(j) &&
      scopes(u).includes(j.scope) &&
      lease?.runner === u.id &&
      lease.token === a.token &&
      lease.until > Date.now(),
    '租约已失效',
    409,
  );
  if (op === 'heartbeat') {
    lease.until = Date.now() + (lease.leaseSeconds ?? defaultSeconds) * 1000;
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
    ensure(lease.until > Date.now(), '租约已失效', 409);
    await db.save(j);
    return { step };
  }
  ensure(op === 'result', '未知节点操作', 404);
  delete j.leases[a.index];
  const r = a.report;
  if (r.status === 'infra' && j.attempts[a.index] < 3) {
    // Expired marker only: no token, no capacity reservation, no case or source data.
    j.leases[a.index] = { runner: u.id, until: now };
    await db.save(j);
    return { retry: true };
  }
  if (j.kind === 'verification') {
    recordVerification(j, a.index, r);
    ensure(lease.until > Date.now(), '租约已失效', 409);
    await db.save(j);
    return { state: j.state };
  }
  if (r.status === 'ok' && j.requirements.steps > 1)
    ensure(monotone(r) && r.ms <= j.requirements.timeMs, '用例计量无效', 422);
  if (prev) delete j.checks[a.index];
  const { diagnostic, ...small } = r;
  j.parts[a.index] = {
    ...small,
    detail: await putReport(r),
    runner: u.id,
    environment: lease.environment,
    ...(lease.started == null ? {} : { turnaroundMs: Math.max(0, now - lease.started) }),
    ...(j.attempts[a.index] > 1 ? { retries: j.attempts[a.index] - 1 } : {}),
  };
  if (r.status !== 'ok') {
    j.state = 'failed';
    j.failure = r.status;
    j.leases = {};
  } else if (Object.keys(j.parts).length === j.total) {
    const v = await db.get('version', j.version),
      p = await read(v.hash),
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
  ensure(lease.until > Date.now(), '租约已失效', 409);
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
