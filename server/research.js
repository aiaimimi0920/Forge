import { z } from 'zod';
import { key, label, ident, num, files, pos, lang } from './schema.js';
import { admin, enqueue, canRead } from './arena.js';
import { readableCases } from './datasets.js';
import { ensure, secret } from './db.js';
import { select, analyze, trial, utility, frontier } from './optimizer.js';
import { configureRetest, interruptRetest, screenTrial } from './retest.js';
import { validateRelay, relayBrief } from './relay.js';
import { nextProfile, pinnedNode, researchCheck } from './preflight.js';
import { abandon, meter, settle } from './meter.js';
import { session, directorSession, checkDriver } from './director.js';
import { researchStatus } from './research-status.js';
const config = z.strictObject({
  arena: key,
  base: key.optional(),
  language: lang.optional(),
  independentRounds: z.int().min(0).max(300).default(0),
  relay: z.boolean().optional(),
  repairFailures: z.boolean().default(false),
  retest: z.strictObject({ node: key, limit: pos.max(10) }).optional(),
  strategy: z.enum(['grid', 'random', 'bayes', 'ablation', 'evolution', 'agent']),
  space: z.record(ident, z.array(num).min(1).max(64)).default({}),
  seeds: z.array(z.int()).min(1).max(10).default([0]),
  objective: ident.default('score'),
  weights: z.record(ident, num.positive().max(1)).optional(),
  limit: pos.max(300),
  patience: pos.max(300).default(10),
  minutes: pos.max(10080),
  agents: z
    .array(z.strictObject({ id: key, model: label, strategy: label }))
    .max(12)
    .default([]),
  tokens: z.int().nonnegative().default(0),
  micros: z.int().nonnegative().default(0),
  callTokens: pos.default(4096),
  callMicros: pos.default(1),
});
const target = z.strictObject({ id: key });
const step = target.extend({ run: key.optional() });
const tick = z.union([
  step,
  step.extend({ prepare: z.literal(true) }),
  step.extend({ ready: z.strictObject({ rev: pos, model: label }) }),
]);
export async function research(db, u, op, x) {
  if (op === 'research') {
    admin(u);
    const c = config.parse(x),
      a = await db.get('arena', c.arena),
      j = c.base ? await db.get('job', c.base) : null,
      v = await db.get('version', a.version);
    ensure(
      (j
        ? j.arena === a.id &&
          j.stage === 'official' &&
          j.state === 'done' &&
          (!c.language || c.language === j.language)
        : c.strategy === 'agent' && v.languages.includes(c.language)) &&
        (c.objective === 'score' || Object.hasOwn(v.objectives, c.objective)),
      '起点或目标无效',
      422,
    );
    ensure(
      !Object.hasOwn(c.space, 'seed') &&
        Object.keys(c.space).length <= 12 &&
        Object.values(c.space).reduce((s, r) => s * r.length, 1) <= 2048,
      '参数空间过大或含 seed',
      422,
    );
    const weights = c.weights ?? { [c.objective]: 1 };
    ensure(
      Object.keys(weights).length &&
        Object.keys(weights).every((k) => k === 'score' || Object.hasOwn(v.objectives, k)) &&
        Object.values(weights).reduce((a, b) => a + b, 0) <= 1.000001,
      '目标不存在或权重总和超过 1',
      422,
    );
    ensure(
      new Set(c.seeds).size === c.seeds.length && (c.strategy === 'agent' || c.limit % c.seeds.length === 0),
      '种子须唯一，提交上限须为种子数的整数倍',
      422,
    );
    if (c.relay) validateRelay(c, a);
    if (c.strategy === 'agent') {
      ensure(new Set(c.agents.map(({ id }) => id)).size === c.agents.length, '参赛身份不能重复', 422);
      ensure(
        c.agents.length && c.tokens >= c.callTokens && c.micros >= c.callMicros,
        '需要参赛者及预算',
        422,
      );
      for (const { id } of c.agents) {
        const agent = await db.get('identity', id);
        ensure(agent.scope === a.scope && agent.role === 'agent' && !agent.revoked);
      }
    } else
      ensure(
        Object.keys(c.space).length && !c.agents.length && !c.independentRounds && !c.repairFailures,
        '请定义搜索空间且不要设置 Agent 专用选项',
        422,
      );
    const t = db.create('task', a.scope, {
      ...c,
      language: j?.language ?? c.language,
      weights,
      directions: Object.fromEntries(Object.keys(weights).map((k) => [k, v.objectives[k] || 'max'])),
      state: 'active',
      history: [],
      jobs: [],
      deadline: Date.now() + c.minutes * 60000,
      spentTokens: 0,
      spentMicros: 0,
    });
    if (t.retest) await configureRetest(db, t, v, j);
    return db.save(t);
  }
  const args = (
    op === 'proposal'
      ? target.extend({
          token: label,
          files,
          note: z.string().max(2000),
          parents: z.array(key).max(8).default([]),
          tokens: z.int().nonnegative(),
          micros: z.int().nonnegative(),
          meter: meter.optional(),
        })
      : op === 'tick'
        ? tick
        : op === 'directorsession'
          ? session
          : target
  ).parse(x);
  const t = await db.get('task', args.id);
  ensure(u.role === 'admin' || (u.role === 'director' && u.scope === t.scope));
  if (op === 'researchcheck') return researchCheck(db, t);
  if (op === 'researchstatus') {
    admin(u);
    return researchStatus(db, t);
  }
  if (op === 'directorsession') return directorSession(db, t, u, args);
  if (op === 'tick') await checkDriver(db, t, u, args.run);
  if (args.ready) ensure(t.strategy === 'agent' && args.ready.rev === t.rev, '任务已变化，请重新检查', 409);
  if (['pause', 'resume', 'stop'].includes(op)) {
    admin(u);
    ensure(['active', 'paused'].includes(t.state), '任务已结束', 409);
    t.state = { pause: 'paused', resume: 'active', stop: 'cancelled' }[op];
    const pending = [];
    if (op === 'stop') {
      pending.push(...(await interruptRetest(db, t)));
      abandon(t);
      if (t.jobs.length) {
        const job = await db.get('job', t.jobs.at(-1));
        if (['queued', 'running'].includes(job.state)) {
          job.state = 'cancelled';
          job.leases = {};
          pending.push(job);
        }
      }
    }
    if (op === 'resume') await db.save(t);
    else await db.stopDirector(t, ...pending);
    return { state: t.state };
  }
  ensure(t.state === 'active', '任务未运行', 409);
  async function finish(reason) {
    t.state = 'done';
    // A terminal event cannot certify an outstanding provider charge.
    t.reason = reason;
    abandon(t);
    await db.save(t, ...(await interruptRetest(db, t)));
    return { state: t.state, reason: t.reason };
  }
  if (t.deadline <= Date.now()) return finish('deadline');
  const a = await db.get('arena', t.arena),
    base = t.base ? await db.get('job', t.base) : null;
  const language = base?.language ?? t.language;
  if (a.frozen || (a.end && a.end <= Date.now())) return finish('frozen');
  if (a.start > Date.now()) return { state: 'scheduled' };
  if (op === 'proposal') {
    const ticket = t.ticket;
    ensure(
      ticket && ticket.token === args.token && ticket.by === u.id && ticket.until > Date.now(),
      '研发许可失效',
      409,
    );
    ensure(args.tokens <= t.callTokens && args.micros <= t.callMicros, '超过单轮预算', 409);
    ensure(
      args.parents.every((id) => ticket.parents?.includes(id)),
      '父版本不属于本轮许可',
      403,
    );
    if (ticket.relayParent)
      ensure(
        a.sharing === 'collab' && args.parents.includes(ticket.relayParent),
        '接力提案必须引用本轮指定的基准版本',
        403,
      );
    const agent = await db.get('identity', ticket.agent);
    ensure(!agent.revoked);
    settle(t, args);
    const job = await enqueue(
      db,
      agent,
      { arena: a.id, language, files: args.files, parents: args.parents, note: args.note },
      t,
    );
    return { job: job.id };
  }
  if (t.ticket) {
    if (t.ticket.until > Date.now()) return { state: 'inflight' };
    return finish('unknown');
  }
  const jobs = await db.trials(t.scope, t.jobs);
  ensure(jobs.length === t.jobs.length, '实验记录缺失', 503);
  if (jobs.some((j) => ['queued', 'running'].includes(j.state))) return { state: 'waiting' };
  const n = t.strategy === 'agent' ? 1 : t.seeds.length;
  const priorRounds = t.history.length;
  if (jobs.length && jobs.length === n * (t.history.length + 1)) {
    const group = jobs.slice(-n);
    const entry = trial(group, t);
    if (t.screen) {
      entry.review = await screenTrial(db, t, jobs, a);
      if (!entry.review) return { state: 'waiting' };
    }
    t.history.push(entry);
    t.analysis = analyze(t.history, t.space);
    t.analysis.pareto = frontier(t.history, t.directions);
    if (entry.review?.outcome === 'stopped') return finish('retestStopped');
    if ((t.screen ?? t.analysis).stale >= t.patience) return finish('plateau');
    if (t.screen && t.screen.used >= t.retest.limit) return finish('retestLimit');
  }
  if (jobs.length >= t.limit) return finish('limit');
  if (t.strategy === 'agent') {
    if (t.spentTokens + t.callTokens > t.tokens || t.spentMicros + t.callMicros > t.micros)
      return finish('budget');
    const { stop, independent, relay, profile, agent } = await nextProfile(db, t, a, jobs);
    if (stop) return finish(stop);
    if (t.relay && agent.revoked) return finish('identityRevoked');
    ensure(!agent.revoked);
    if ((a.counts[agent.id] || 0) >= a.limit) return finish('quota');
    if (args.prepare || args.ready) {
      if (args.ready) ensure(args.ready.model === profile.model, '本轮模型已变化，请重新检查', 409);
      // Commit completed reviews even if the local configuration check fails.
      if (args.prepare && t.history.length > priorRounds) await db.save(t);
      if ((await pinnedNode(db, t, a)) === 'unavailable')
        return { state: 'waiting', reason: 'nodeUnavailable' };
      if (args.prepare)
        return {
          state: 'prepare',
          rev: t.rev,
          model: profile.model,
          maxTokens: t.callTokens,
          maxMicros: t.callMicros,
          deadline: Math.min(t.deadline, a.end || Infinity),
        };
    }
    const recent = jobs.filter((j) => j.owner === agent.id).slice(-5);
    const last = recent.at(-1);
    // Only this agent's last attempt can be returned for repair. Never send a
    // peer's failed source, even after the independent phase in a collab arena.
    const repair =
      t.repairFailures &&
      last?.state === 'failed' &&
      ['wrong', 'compile', 'runtime', 'timeout', 'memory', 'output'].includes(last.failure) &&
      canRead(last, agent, a);
    const preferred = t.relay && independent ? undefined : t.screen?.leader;
    const pool = [base, ...jobs]
      .filter(
        (j) =>
          j &&
          j.state === 'done' &&
          (!independent || j.owner === agent.id) &&
          (!relay || j.id === relay.parent || j.owner === agent.id) &&
          canRead(j, agent, a),
      )
      .sort(
        (a, b) =>
          Number(b.id === preferred) - Number(a.id === preferred) ||
          utility(b.scores, t) - utility(a.scores, t),
      )
      .slice(0, repair ? 2 : 3);
    if (repair) pool.push(last);
    const parents = pool.filter((j) => j.owner === agent.id || a.sharing === 'collab').map((j) => j.id);
    if (relay) ensure(parents.includes(relay.parent), '无法读取接力基准', 403);
    const p = await db.read((await db.get('version', a.version)).hash);
    const examples = await readableCases(db, p, true);
    const references = await Promise.all(
      pool.map(async (j) => ({
        id: j.id,
        forkable: parents.includes(j.id),
        ...(j.state === 'failed' ? { failure: j.failure } : { scores: j.scores }),
        source: await db.read(j.source),
      })),
    );
    const now = Date.now();
    if (now >= t.deadline) return finish('deadline');
    if (a.end && now >= a.end) return finish('frozen');
    if (args.ready) ensure(Math.min(t.deadline, a.end || Infinity) > now + 5000, '研发授权即将过期', 409);
    t.spentTokens += t.callTokens;
    t.spentMicros += t.callMicros;
    t.ticket = {
      token: secret(),
      agent: agent.id,
      parents,
      ...(relay && { relayParent: relay.parent }),
      by: u.id,
      until: Math.min(t.deadline, a.end || Infinity, now + 600000),
    };
    await db.save(t);
    return {
      state: 'generate',
      meterVersion: 1,
      token: t.ticket.token,
      profile,
      language,
      independent,
      ...(relay && { relay: relayBrief(t, relay.parent) }),
      constraints: {
        timeMs: p.timeMs,
        memoryMB: p.memoryMB,
        steps: p.steps,
        dependencies: p.dependencies,
        type: p.type,
      },
      statement: p.statement,
      targets: { directions: t.directions, weights: t.weights },
      recent: recent.map(({ id, scores, failure, note }) => ({ id, scores, failure, note })),
      interface: p.interface,
      sdk: p.sdk[language],
      ...examples,
      references,
      maxTokens: t.callTokens,
      maxMicros: t.callMicros,
      deadline: t.ticket.until,
    };
  }
  const offset = jobs.length % n;
  const point = offset ? jobs.at(-1).params : select(t.space, t.strategy, t.history);
  if (!point) return finish('exhausted');
  if (t.screen && (a.counts.admin || 0) >= a.limit) return finish('quota');
  const src = await db.read(base.source);
  const parents = [...new Set([base.id, t.screen ? t.screen.leader : t.analysis?.best?.id].filter(Boolean))];
  const job = await enqueue(
    db,
    { id: 'admin', role: 'admin', name: '参数搜索' },
    {
      arena: a.id,
      language: base.language,
      files: src.files,
      params: { ...base.params, ...point, seed: t.seeds[offset] },
      parents,
      note: t.strategy,
    },
    t,
  );
  return { state: 'submitted', job: job.id };
}
