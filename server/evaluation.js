import { ensure } from './db.js';
import { summarize } from './score.js';
import { materialize } from './datasets.js';
import { executionSummary, recordStartupTimeout } from './execution.js';
import { experimentStep, recordExperiment } from './experiment-run.js';
import { verificationCase, recordVerification, testingWrong } from './verification-run.js';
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
    !node.paused &&
    node.status !== 'paused' &&
    node.scope === job.scope &&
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
export function validCalibration(current, reference = current) {
  return (
    !!current &&
    !!reference &&
    current.workload === reference.workload &&
    current.environment === reference.environment &&
    current.measuredAt <= Date.now() &&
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

export async function material(db, j, index) {
  const verifying = j.kind === 'verification',
    measuring = j.kind === 'experiment',
    read = db.read;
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
  return {
    job: j.id,
    index,
    problem,
    test,
    resume,
    source,
    sourceHash,
    stage: j.stage,
    owner: j.owner,
    scope: j.scope,
    version: j.version ?? j.hash,
  };
}
export async function record(db, j, a, lease) {
  const now = Date.now(),
    u = { id: lease.unitId },
    read = db.read,
    putReport = db.put,
    shortSeconds = 45;
  const prev = j.checks?.[a.index];
  const monotone = (stats) => !prev || ['ms', 'memory', 'cpu'].every((k) => stats[k] >= prev[k]);
  delete j.leases[a.index];
  const r = a.report;
  const startupTimeout = recordStartupTimeout(j, u.id, r);
  if (r.status === 'infra' && j.attempts[a.index] < 3) {
    // Expired marker only: no token, no capacity reservation, no case or source data.
    j.leases[a.index] = { unitId: u.id, until: now };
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
    orchTask: a.task,
    unitId: u.id,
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
