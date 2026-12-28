import { z } from 'zod';
import { key, label, lang, contest, submission, identity } from './schema.js';
import { schedule, checkAncestor, lineage } from './seasons.js';
import { page, upload, shard, draftProblem, snapshot, readableCases } from './datasets.js';
import { ensure, digest, secret } from './db.js';
import { monitoredTasks, watchWindow } from './research-watch.js';
import { board } from './score.js';
import { checkSource } from './source.js';
import { verifyApi, checkIdle, verificationView } from './verification.js';
import { makeJob, visibleJob, validCalibration } from './scheduler.js';
import { jobProgress } from './progress.js';
import { dispatchReport, executionSummary } from './execution.js';
import { compareTiming, timingDraft } from './timing.js';
import { experimentApi } from './experiments.js';
import { dispatch, monitoredFleet, scopes } from './fleet.js';
const one = z.strictObject({ id: key }),
  jobPage = page.extend({ poll: z.boolean().optional() }),
  scope = z.strictObject({ project: key });
export const admin = (u) => ensure(u.role === 'admin');
export const member = (u, s) =>
  u.role === 'admin' || (u.scope === s && !['guest', 'runner'].includes(u.role));
export function canRead(j, u, a) {
  return (
    member(u, j.scope) &&
    (u.role === 'admin' ||
      u.id === j.owner ||
      (j.stage === 'official' &&
        (['open', 'collab'].includes(a.sharing) ||
          (a.sharing === 'delayed' && a.end && a.end <= Date.now()))))
  );
}
function checkAdmission(a, u) {
  const now = Date.now();
  ensure(now >= a.start && (!a.end || now < a.end) && !a.frozen, '竞赛尚未开始或已冻结', 409);
  ensure((a.counts[u.id] || 0) < a.limit, '已达提交上限', 429);
}
export async function enqueue(db, u, data, task) {
  const src = submission.parse(data),
    a = await db.get('arena', src.arena);
  ensure(member(u, a.scope) && ['admin', 'agent', 'member', 'author'].includes(u.role));
  const v = await db.get('version', a.version),
    p = await db.read(v.hash);
  checkSource(p, src);
  checkAdmission(a, u);
  for (const parent of src.parents) {
    const j = await db.get('job', parent);
    await checkAncestor(db, u, j, a, canRead);
  }
  const job = makeJob(
    db,
    a,
    v,
    u,
    src,
    await db.put({ language: src.language, files: src.files, params: src.params }),
    p,
  );
  if (task) job.watch = watchWindow(p.timeMs, p.repeat);
  try {
    await db.saveSubmission(job, task && { ...task, jobs: [...task.jobs, job.id] });
  } catch (e) {
    // Diagnose only confirmed rollbacks. Never replay a possibly committed submission.
    if (e.status === 409) checkAdmission(await db.get('arena', a.id), u);
    throw e;
  }
  return visibleJob(job, u);
}
const safeIdentity = ({ digest, subject, ...i }) => ({ ...i, canRotate: !!digest && !i.revoked });
// Fetch only the allowed collections in a single snapshot. Keep large job
// fragments and other members' private records out of the D1 response.
async function workspaceRows(db, project, user, inside) {
  const groups = {
    version: [],
    arena: [],
    job: [],
    identity: [],
    draft: [],
    package: [],
    task: [],
    director: [],
    experiment: [],
    pool: [],
  };
  const kinds =
    user.role === 'admin'
      ? Object.keys(groups)
      : inside
        ? ['version', 'arena', 'job', 'draft', 'package']
        : ['version', 'arena'];
  const rows = await db
    .sql(
      `WITH parent AS (SELECT * FROM records WHERE id=? AND kind='project')
       SELECT id,scope,kind,rev,created,data,NULL AS completed FROM parent
       UNION ALL
       SELECT id,scope,kind,rev,created,
       CASE WHEN kind='job' THEN json_remove(data,'$.leases','$.checks','$.parts','$.attempts','$.handoffs','$.startupTimeouts')
         WHEN kind='experiment' THEN json_object('state',json_extract(data,'$.state'),'watch',json_extract(data,'$.watch'))
         ELSE data END AS data,
       CASE WHEN kind='job' THEN (SELECT count(*) FROM json_each(records.data,'$.parts')) END AS completed
     FROM records WHERE scope=(SELECT id FROM parent WHERE ? OR json_extract(data,'$.public')=1)
       AND kind IN (SELECT value FROM json_each(?))
       AND (kind!='experiment' OR (json_extract(data,'$.task') IS NOT NULL AND json_extract(data,'$.state') IN ('queued','running')))
       AND (?='admin' OR kind IN ('version','arena') OR
         (json_extract(data,'$.owner')=? AND (kind!='job' OR json_extract(data,'$.stage')!='final')))
     ORDER BY kind,created`,
      project,
      Number(inside),
      JSON.stringify(kinds),
      user.role,
      user.id ?? null,
    )
    .all();
  const parent = rows.results.find((r) => r.kind === 'project');
  ensure(parent, '记录不存在', 404);
  const p = db.decode(parent);
  ensure(inside || p.public);
  for (const row of rows.results) {
    if (row.kind === 'project') continue;
    const item = db.decode(row);
    if (row.kind === 'job') item.completed = row.completed;
    groups[row.kind].push(item);
  }
  return { project: p, ...groups };
}
export async function arenaApi(db, u, op, x) {
  if (['verifydraft', 'verification', 'cancelverify'].includes(op)) return verifyApi(db, u, op, x);
  if (op === 'dispatch') return dispatch(db, u, x);
  if (['experiments', 'startexperiment', 'experiment', 'cancelexperiment', 'researchnodes'].includes(op)) {
    admin(u);
    return experimentApi(db, u, op, x);
  }
  if (op === 'timingnodes' || op === 'timingdraft') {
    admin(u);
    return timingDraft(db, u, op, x);
  }
  const get = (kind) => db.get(kind, one.parse(x).id);
  if (op === 'projects') {
    if (!u.subject) return (await db.list('project')).filter((p) => member(u, p.id) || p.public);
    // The active_subject index guarantees at most one live grant per project.
    const { results } = await db
      .sql(
        `SELECT p.*, i.id AS grantId FROM records p
       LEFT JOIN records i ON i.kind='identity' AND i.scope=p.id
         AND json_extract(i.data,'$.subject')=? AND json_extract(i.data,'$.revoked') IS NULL
       WHERE p.kind='project' AND (json_extract(p.data,'$.public')=1 OR i.id IS NOT NULL)
       ORDER BY p.created`,
        u.subject,
      )
      .all();
    ensure(
      results.some((r) => r.id === u.scope && r.grantId === u.id),
      '请管理员核对主体授权',
    );
    return results.map((r) => ({
      ...db.decode(r),
      switchIdentity: r.grantId && r.grantId !== u.id ? r.grantId : undefined,
    }));
  }
  if (op === 'project') {
    admin(u);
    const data = z.strictObject({ name: label, language: lang, public: z.boolean().default(false) }).parse(x);
    return db.save(db.create('project', 'root', data));
  }
  if (op === 'access') {
    admin(u);
    const data = identity.parse(x);
    await db.get('project', data.project);
    const token = secret();
    const i = db.create('identity', data.project, {
      ...data,
      digest: data.subject ? null : await digest(token),
    });
    await db.save(i);
    return { ...safeIdentity(i), token: data.subject ? undefined : token };
  }
  if (op === 'revoke') {
    admin(u);
    const i = await get('identity');
    i.revoked = true;
    i.digest = null;
    await db.save(i);
    return safeIdentity(i);
  }
  if (op === 'workspace') {
    const { project, includeRunners } = scope.extend({ includeRunners: z.boolean().optional() }).parse(x),
      inside = member(u, project);
    const {
      project: p,
      version: versions,
      arena: arenas,
      job: jobs,
      identity: people,
      draft: drafts,
      package: packages,
      task: tasks,
      director: sessions,
      experiment: pairs,
      pool: pools,
    } = await workspaceRows(db, project, u, inside);
    const visible = versions
      .filter((v) => inside || v.public)
      .map(({ hash, requirements, ...v }) => (inside ? { ...v, requirements } : v));
    return {
      project: p,
      versions: visible,
      arenas: arenas
        .filter((a) => visible.some((v) => v.id === a.version))
        .map(({ counts, ...a }) => ({ ...a, submissions: inside ? counts[u.id] || 0 : undefined })),
      jobs: inside
        ? jobs
            .filter((j) => u.role === 'admin' || (j.owner === u.id && j.stage !== 'final'))
            .map((j) => visibleJob(j, u))
        : [],
      people: u.role === 'admin' ? people.map(safeIdentity) : [],
      ...(includeRunners && u.role === 'admin' ? { runners: await monitoredFleet(db, project) } : {}),
      drafts: inside
        ? drafts.filter((d) => u.role === 'admin' || d.owner === u.id).map(({ hash, ...d }) => d)
        : [],
      packages: inside
        ? packages
            .filter((b) => u.role === 'admin' || b.owner === u.id)
            .map((b) => (u.role === 'admin' ? b : { ...b, validation: { final: b.validation.final } }))
        : [],
      tasks: u.role === 'admin' ? monitoredTasks(tasks, sessions, arenas, jobs, pairs) : [],
      cloud: pools[0],
    };
  }
  if (op === 'shard') {
    const data = upload.parse(x);
    ensure(member(u, data.project) && ['admin', 'author'].includes(u.role));
    return shard(db, u, data);
  }
  if (op === 'readshard') {
    const row = await get('shard');
    ensure(u.role === 'admin' || (u.role === 'author' && row.scope === u.scope && row.owner === u.id));
    return { id: row.id, cases: await db.read(row.index[0].ref) };
  }
  if (op === 'draft') {
    const a = scope.extend({ id: key.optional(), rev: z.int().optional(), problem: draftProblem }).parse(x);
    ensure(member(u, a.project) && ['admin', 'author'].includes(u.role));
    const p = await db.get('project', a.project);
    a.problem.languages ??= [p.language];
    const d = a.id ? await db.get('draft', a.id) : db.create('draft', p.id, { owner: u.id });
    ensure(d.scope === p.id && (u.role === 'admin' || d.owner === u.id));
    ensure(!a.id || a.rev === d.rev, '草稿已变更', 409);
    await checkIdle(db, d);
    delete d.verification;
    Object.assign(d, {
      title: a.problem.title,
      code: a.problem.code,
      hash: await db.put(await snapshot(db, u, p.id, a.problem)),
    });
    return db.save(d);
  }
  if (op === 'edit') {
    const d = await get('draft');
    ensure(u.role === 'admin' || (u.role === 'author' && d.scope === u.scope && d.owner === u.id));
    const problem = await db.read(d.hash);
    if (problem.shards) delete problem.cases;
    const report = d.verification
      ? verificationView(await db.get('verification', d.verification))
      : undefined;
    return { ...d, problem, report };
  }
  if (op === 'publish') {
    admin(u);
    const data = one.extend({ rev: z.int() }).parse(x),
      d = await db.get('draft', data.id);
    ensure(d.rev === data.rev && d.published !== d.hash, '草稿已变更或已发布', 409);
    await checkIdle(db, d);
    const {
      title,
      code,
      type,
      policy,
      node,
      profile,
      dependencies,
      memoryMB,
      feedback,
      languages,
      public: isPublic,
      objectives,
      checker,
    } = await db.read(d.hash);
    let baseline;
    if (node) {
      const n = await db.get('identity', node);
      if (type === 'benchmark' || policy === 'benchmark') {
        baseline = n.calibrations?.[profile];
        ensure(
          validCalibration(baseline) &&
            baseline.dependencies.length === dependencies.length &&
            dependencies.every((d) => baseline.dependencies.includes(d)),
          '请先在指定镜像上重新校准基准节点',
          422,
        );
      }
      ensure(
        scopes(n).includes(d.scope) &&
          n.role === 'runner' &&
          !n.revoked &&
          n.trusted &&
          n.memoryMB >= memoryMB &&
          n.profiles.includes(profile) &&
          n.types.includes(type) &&
          languages.every((k) => n.languages.includes(k)) &&
          (!['local', 'cloud'].includes(policy) || policy === n.location) &&
          (!(type === 'benchmark' || policy === 'benchmark') || n.calibrated),
        '指定节点不可用或能力不符',
        422,
      );
    }
    const v = db.create('version', d.scope, {
      hash: d.hash,
      title,
      code,
      type,
      public: isPublic,
      languages,
      objectives,
      requirements: {
        baseline,
        policy,
        node,
        profile,
        dependencies,
        type,
        memoryMB,
        feedback,
        privateChecker: !!checker,
      },
    });
    d.published = d.hash;
    await db.save(v, d);
    return v;
  }
  if (op === 'problem') {
    const { id, offset, limit } = page.parse(x),
      v = await db.get('version', id);
    ensure(member(u, v.scope) || (v.public && (await db.get('project', v.scope)).public));
    const { checker, cases, shards, ...p } = await db.read(v.hash);
    if (!member(u, v.scope)) delete p.node;
    return {
      ...p,
      ...(await readableCases(db, { cases }, member(u, v.scope), offset, limit)),
    };
  }
  if (op === 'arena') {
    admin(u);
    const data = contest.parse(x);
    const v = await db.get('version', data.version);
    return schedule(db, v.scope, data);
  }
  if (op === 'freeze') {
    admin(u);
    const a = await get('arena');
    a.frozen = true;
    return db.save(a);
  }
  if (op === 'submit') return enqueue(db, u, x);
  if (op === 'board') {
    const a = await get('arena'),
      v = await db.get('version', a.version);
    ensure(member(u, a.scope) || (v.public && (await db.get('project', a.scope)).public));
    const rows = await db
      .sql(
        "SELECT id,created,json_extract(data,'$.scores') AS scores,json_extract(data,'$.name') AS name,json_extract(data,'$.language') AS language FROM records WHERE kind='job' AND json_extract(data,'$.arena')=? AND json_extract(data,'$.stage')='official' AND json_extract(data,'$.state')='done' ORDER BY created,id",
        a.id,
      )
      .all();
    return board(
      rows.results.map((r) => ({ ...r, stage: 'official', state: 'done', scores: JSON.parse(r.scores) })),
      v.objectives,
    );
  }
  if (op === 'lineage') return lineage(db, u, one.parse(x).id, canRead);
  if (op === 'timing') {
    const { base, candidate } = z.strictObject({ base: key, candidate: key }).parse(x);
    ensure(u.role !== 'guest');
    const jobs = await Promise.all([base, candidate].map((id) => db.get('job', id)));
    // Shared source access does not grant access to another entrant's execution history.
    ensure(jobs.every((j) => member(u, j.scope) && (u.role === 'admin' || u.id === j.owner)));
    return compareTiming(db, ...jobs);
  }
  if (['job', 'cancel', 'source', 'final', 'archive'].includes(op)) {
    const { id, offset, limit, poll } = (op === 'job' ? jobPage : one).parse(x);
    const j = await db.get('job', id),
      a = await db.get('arena', j.arena);
    ensure(canRead(j, u, a) && (j.stage !== 'final' || u.role === 'admin'));
    if (op === 'source') return db.read(j.source);
    if (op === 'job') {
      const out = visibleJob(j, u);
      if (poll) {
        if (u.role === 'admin' || j.owner === u.id) {
          const now = Date.now();
          if (j.state === 'queued') out.queueMs = Math.max(0, now - j.created);
          else if (j.queueMs != null) out.queueMs = j.queueMs;
          out.progress = await jobProgress(db, j, now);
          const execution = j.execution ?? executionSummary(j);
          if (execution) out.execution = execution;
          if (u.role === 'admin') {
            const report = await dispatchReport(db, j, now);
            if (report) out.dispatch = report;
          }
        }
        // Polling ignores partial details; fetch the requested page only at completion.
        if (['queued', 'running'].includes(j.state)) return out;
      }
      if (u.role === 'admin' || j.stage === 'dev') {
        out.next = offset + limit < out.completed ? offset + limit : null;
        out.details = await Promise.all(
          Object.entries(j.parts)
            .slice(offset, offset + limit)
            .map(async ([index, { detail, runner, environment, ...part }]) => ({
              index: Number(index),
              ...part,
              ...(u.role === 'admin' ? { runner, environment } : {}),
              ...(await db.read(detail)),
            })),
        );
      }
      return out;
    }
    if (op === 'cancel') {
      ensure(u.role === 'admin' || j.owner === u.id);
      ensure(['queued', 'running'].includes(j.state), '任务已结束', 409);
      j.state = 'cancelled';
      j.leases = {};
      await db.save(j);
      return visibleJob(j, u);
    }
    admin(u);
    ensure(j.state === 'done', '评测未通过', 409);
    const v = await db.get('version', j.version),
      p = await db.read(v.hash);
    if (op === 'final') {
      ensure(j.stage === 'official', '需要正式成绩', 409);
      const replay = makeJob(
        db,
        a,
        v,
        { id: j.owner, name: j.name },
        { ...j, parents: [j.id], stage: 'final' },
        j.source,
        p,
      );
      return db.save(replay);
    }
    ensure(j.stage === 'final' && j.validation, '需通过独立终测', 409);
    return db.save(
      db.create('package', j.scope, {
        job: j.id,
        version: j.version,
        language: j.language,
        name: j.name,
        validation: j.validation,
        owner: j.owner,
      }),
    );
  }
  if (op === 'export') {
    const b = await get('package'),
      j = await db.get('job', b.job);
    ensure(u.role === 'admin' || u.id === j.owner);
    if (u.role !== 'admin') delete b.validation.general;
    const v = await db.get('version', j.version),
      p = await db.read(v.hash);
    return {
      manifest: b,
      source: await db.read(j.source),
      sha256: j.source,
      profile: p.profile,
      dependencies: p.dependencies,
      interface: p.interface,
      sdk: p.sdk[j.language] || {},
    };
  }
  ensure(false, '未知操作', 404);
}
