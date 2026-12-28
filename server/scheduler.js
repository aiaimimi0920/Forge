import { ensure, secret } from './db.js';
import { summarize } from './score.js';
import { report, key, label, ident } from './schema.js';
import { z } from 'zod';
import { materialize } from './datasets.js';
import { fleet, scopes } from './fleet.js';
import {
  capacityFor,
  carryTurn,
  competingStart,
  constrained,
  fasterTailPeer,
  orderQueue,
  pendingJobs,
  placementHints,
  pythonCheck,
  retryContext,
  spareDemand,
  warmJobs,
  yieldRetry,
} from './placement.js';
import { executionSummary, recordHandoff, recordStartupTimeout } from './execution.js';
import { experimentStep, recordExperiment } from './experiment-run.js';
import {
  verificationCase,
  recordVerification,
  failVerification,
  nextVerificationIndex,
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
    (!req.environment || (req.environment === hello.environment && !hello.recovering)) &&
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

const tailGrace = Symbol('tailGrace');
export async function runner(
  db,
  u,
  op,
  input,
  shortLease = false,
  linkRecovering = false,
  startupHeader,
  pressureHeader,
  warmHeader,
) {
  const local = op === 'claim' && shortLease && u.location === 'local';
  const hints = local ? placementHints(linkRecovering, startupHeader, pressureHeader) : {};
  const warm = local ? warmJobs(warmHeader) : [];
  // Only immutable blobs survive a rolled-back write, never the queue or lease state.
  const blobs = new Map();
  const read = (hash) => {
    if (!blobs.has(hash)) blobs.set(hash, db.read(hash));
    return blobs.get(hash);
  };
  let detail;
  const putReport = (value) => (detail ??= db.put(value));
  const context = { shortLease, hints, warm, read, putReport, grace: competingStart(hints, startupHeader) };
  for (let n = 0; ; n++) {
    try {
      const result = await execute(db, u, op, input, context);
      if (result !== tailGrace) return result;
      // No reservation or transaction is held. Re-read eligibility, queue and
      // leases after the pause; a revision conflict must not restart the timer.
      context.grace = false;
      await new Promise((resolve) => setTimeout(resolve, 350));
      ensure((await db.get('identity', u.id)).rev === u.rev, '节点配置已更新', 409);
      return await execute(db, u, op, input, context);
    } catch (e) {
      if (n >= 3 || e.status !== 409 || e.message !== '状态已更新，请重新读取') throw e;
      // Never re-authorize a stale claim after a rotation, pause or share withdrawal.
      if (op === 'claim' && (await db.get('identity', u.id)).rev !== u.rev) throw e;
    }
  }
}
async function execute(db, u, op, input, { shortLease, hints, warm, read, putReport, grace }) {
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
    const jobs = await pendingJobs(db, scopes(u));
    const rosters = new Map();
    const eligible = (job, node) =>
      compatible(job, node) && matchingProfile(job.requirements, node.inventory);
    const roster = async (job) => {
      if (!rosters.has(job.scope)) rosters.set(job.scope, await fleet(db, job.scope, now));
      return rosters.get(job.scope);
    };
    const here = {
      ...u,
      seen: now,
      environment: hello.environment,
      inventory: { ...hello, ...hints },
    };
    const hasCapacity = capacityFor(here, roster, eligible, jobs, now);
    const busy = (n) =>
      jobs.some((j) => Object.values(j.leases).some((l) => l.until > now && l.runner === n.id));
    if (busy(u)) return null;
    await orderQueue(jobs, now, here, warm, roster, eligible);
    for (const j of jobs) {
      const verifying = j.kind === 'verification';
      const measuring = j.kind === 'experiment';
      if (measuring && j.deadline <= now) {
        j.state = 'cancelled';
        j.leases = {};
        await db.save(j);
        continue;
      }
      if (!eligible(j, here)) continue;
      const preferred =
        now - j.created < 30000
          ? { preferCloud: 'cloud', preferLocal: 'local' }[j.requirements.policy]
          : null;
      if (preferred && preferred !== u.location && (await hasCapacity(j, preferred))) continue;
      let index = verifying
        ? nextVerificationIndex(j, now)
        : Array.from({ length: j.total }, (_, i) => i).find((i) => !j.parts[i] && !live(j, i, now));
      if (index === undefined) continue;
      const r = j.requirements;
      const demand = constrained(hints) && spareDemand(j, index, now);
      // Spare capacity normally means idle peers. Only a pressured, slow
      // runner can also yield one cold point to the same submission in flight.
      if (demand) {
        const avoidBuild =
          grace && !!hints.pressure && demand === 1 && j.total === 2 && Object.keys(j.attempts).length === 1;
        if (await hasCapacity(j, 'local', { healthyOnly: true, reserve: demand, avoidBuild })) continue;
      } else if (grace && (await fasterTailPeer(j, index, jobs, now, here, roster, eligible)))
        return tailGrace;
      if (
        hints.recovering &&
        !j.attempts[index] &&
        r.timeMs > shortSeconds * 1000 &&
        !r.node &&
        r.policy !== 'benchmark' &&
        r.type !== 'benchmark'
      ) {
        // When the healthy slots are already occupied, one successful case is
        // enough of a link check. Don't serialize every quick case ahead of a long one.
        const canYield = now - j.created < 12000 && (await hasCapacity(j, preferred, { healthyOnly: true }));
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
      const previous = j.leases[index];
      if (previous && (await yieldRetry(j, previous, now, here, preferred, hasCapacity))) continue;
      const step = measuring ? experimentStep(j, index) : null;
      const v = verifying ? j : await db.get('version', j.version),
        sourceHash = step ? j.sources[step.side] : verifying && index >= j.tiers.length ? j.wrong : j.source,
        [p, source] = await Promise.all([read(v.hash), read(sourceHash)]);
      const test = await materialize(
        db,
        verifying
          ? verificationCase(p, index)
          : step
            ? casesFor(p, 'official')[step.point]
            : casesFor(p, j.stage)[index],
      );
      const resume = j.checks?.[index] ? await db.read(j.checks[index].hash) : undefined;
      const { cases, shards, ...problem } = p;
      if (measuring) problem.repeat = 1;
      const started = Date.now();
      if (measuring && j.deadline <= started) continue;
      const fast = shortLease && u.location === 'local';
      here.seen = started;
      const lease = {
        runner: u.id,
        token: secret(),
        started,
        ...(fast ? { leaseSeconds: shortSeconds, ...retryContext(j, index, u.id) } : {}),
        until: Math.min(j.deadline ?? Infinity, started + (fast ? shortSeconds : defaultSeconds) * 1000),
        environment: hello.environment,
      };
      if (!verifying && previous) recordHandoff(j, previous, u.id);
      j.leases[index] = lease;
      // Freeze queue time in the same write as the first lease. A later
      // retry must not invent a first claim for legacy running records.
      if (j.kind === 'job' && j.state === 'queued' && !Object.keys(j.attempts).length)
        j.queueMs = Math.max(0, started - j.created);
      delete j.queueTurn;
      if (!verifying) j.lastClaimedAt = started;
      if (j.watch) j.watch.since ??= started;
      j.attempts[index] = (j.attempts[index] || 0) + 1;
      j.state = 'running';
      await db.save(j, here, ...carryTurn(jobs, j, started));
      return {
        job: j.id,
        index,
        token: lease.token,
        ...(fast ? { leaseSeconds: lease.leaseSeconds } : {}),
        ...(fast ? pythonCheck(j, index, hello.environment) : {}),
        problem,
        test,
        resume,
        source,
        sourceHash,
        stage: j.stage,
      };
    }
    if (
      !u.seen ||
      now - u.seen > 15000 ||
      u.inventory?.recovering !== hints.recovering ||
      u.inventory?.pressure !== hints.pressure ||
      JSON.stringify(u.inventory?.startup) !== JSON.stringify(hints.startup) ||
      u.environment !== hello.environment
    )
      await db.save(here);
    return null;
  }
  const a = (op === 'result' ? token.extend({ report }) : op === 'checkpoint' ? checkpoint : token).parse(
    input,
  );
  const work = await db
    .sql("SELECT * FROM records WHERE id=? AND kind IN ('job','verification','experiment')", a.job)
    .first();
  ensure(work, '记录不存在', 404);
  const j = db.decode(work),
    lease = j.leases[a.index];
  ensure(
    active(j) &&
      (j.deadline == null || j.deadline > Date.now()) &&
      scopes(u).includes(j.scope) &&
      lease?.runner === u.id &&
      lease.token === a.token &&
      lease.until > Date.now(),
    '租约已失效',
    409,
  );
  if (op === 'heartbeat') {
    lease.until = Math.min(
      j.deadline ?? Infinity,
      Date.now() + (lease.leaseSeconds ?? defaultSeconds) * 1000,
    );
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
    if (j.watch) j.watch.since = Date.now();
    ensure(lease.until > Date.now(), '租约已失效', 409);
    await db.save(j);
    return { step };
  }
  ensure(op === 'result', '未知节点操作', 404);
  delete j.leases[a.index];
  const r = a.report;
  const startupTimeout = recordStartupTimeout(j, u.id, r);
  if (r.status === 'infra' && j.attempts[a.index] < 3) {
    // Expired marker only: no token, no capacity reservation, no case or source data.
    j.leases[a.index] = { runner: u.id, until: now };
    if (
      startupTimeout &&
      lease.leaseSeconds === shortSeconds &&
      (j.attempts[a.index] === 1 || lease.firstInfra)
    )
      j.leases[a.index].startupTimeout = true;
    if (lease.firstInfra) j.leases[a.index].firstInfra = lease.firstInfra;
    await db.save(j);
    return { retry: true };
  }
  if (j.watch) j.watch.since = now;
  if (j.kind === 'verification' || j.kind === 'experiment') {
    if (j.kind === 'experiment') recordExperiment(j, a.index, r);
    else recordVerification(j, a.index, r);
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
    Object.assign(j, summary, { state: 'done', finished: now, execution: executionSummary(j) });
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
  const {
    leases,
    parts,
    attempts,
    requirements,
    source,
    groups,
    validation,
    checks,
    lastClaimedAt,
    queueTurn,
    queueMs,
    startupTimeouts,
    watch,
    handoffs,
    execution,
    ...out
  } = j;
  const admin = u.role === 'admin';
  if (execution && (admin || j.owner === u.id)) out.execution = execution;
  if (admin || j.stage === 'dev' || (requirements.feedback === 'group' && j.stage === 'official'))
    out.groups = groups;
  if (admin) out.validation = validation;
  return { ...out, completed: parts ? Object.keys(parts).length : j.completed };
}
