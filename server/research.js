import { z } from 'zod';
import { key, label, ident, num, files, pos, lang } from './schema.js';
import { admin, enqueue, canRead } from './arena.js';
import { readableCases } from './datasets.js';
import { ensure, secret } from './db.js';
import { select, analyze, trial, utility, frontier } from './optimizer.js';
const config = z.strictObject({
  arena: key,
  base: key.optional(),
  language: lang.optional(),
  independentRounds: z.int().min(0).max(300).default(0),
  repairFailures: z.boolean().default(false),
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
        })
      : target
  ).parse(x);
  const t = await db.get('task', args.id);
  ensure(u.role === 'admin' || (u.role === 'director' && u.scope === t.scope));
  if (['pause', 'resume', 'stop'].includes(op)) {
    admin(u);
    ensure(['active', 'paused'].includes(t.state), '任务已结束', 409);
    t.state = { pause: 'paused', resume: 'active', stop: 'cancelled' }[op];
    const pending = [];
    if (op === 'stop') {
      if (t.ticket) t.reason = 'unknown';
      delete t.ticket;
      if (t.jobs.length) {
        const job = await db.get('job', t.jobs.at(-1));
        if (['queued', 'running'].includes(job.state)) {
          job.state = 'cancelled';
          job.leases = {};
          pending.push(job);
        }
      }
    }
    await db.save(t, ...pending);
    return { state: t.state };
  }
  ensure(t.state === 'active', '任务未运行', 409);
  async function finish(reason) {
    t.state = 'done';
    // A terminal event cannot certify an outstanding provider charge.
    t.reason = t.ticket ? 'unknown' : reason;
    delete t.ticket;
    await db.save(t);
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
    const agent = await db.get('identity', ticket.agent);
    ensure(!agent.revoked);
    delete t.ticket;
    t.spentTokens += args.tokens - t.callTokens;
    t.spentMicros += args.micros - t.callMicros;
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
  if (jobs.length && jobs.length === n * (t.history.length + 1)) {
    const group = jobs.slice(-n);
    t.history.push(trial(group, t));
    t.analysis = analyze(t.history, t.space);
    t.analysis.pareto = frontier(t.history, t.directions);
    if (t.analysis.stale >= t.patience) return finish('plateau');
  }
  if (jobs.length >= t.limit) return finish('limit');
  if (t.strategy === 'agent') {
    if (t.spentTokens + t.callTokens > t.tokens || t.spentMicros + t.callMicros > t.micros)
      return finish('budget');
    const profile = t.agents[jobs.length % t.agents.length],
      agent = await db.get('identity', profile.id);
    ensure(!agent.revoked);
    if ((a.counts[agent.id] || 0) >= a.limit) return finish('quota');
    const independent = jobs.length < (t.independentRounds || 0) * t.agents.length;
    const recent = jobs.filter((j) => j.owner === agent.id).slice(-5);
    const last = recent.at(-1);
    // Only this agent's last attempt can be returned for repair. Never send a
    // peer's failed source, even after the independent phase in a collab arena.
    const repair =
      t.repairFailures &&
      last?.state === 'failed' &&
      ['wrong', 'compile', 'runtime', 'timeout', 'memory', 'output'].includes(last.failure) &&
      canRead(last, agent, a);
    const pool = [base, ...jobs]
      .filter(
        (j) => j && j.state === 'done' && (!independent || j.owner === agent.id) && canRead(j, agent, a),
      )
      .sort((a, b) => utility(b.scores, t) - utility(a.scores, t))
      .slice(0, repair ? 2 : 3);
    if (repair) pool.push(last);
    const parents = pool.filter((j) => j.owner === agent.id || a.sharing === 'collab').map((j) => j.id);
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
    t.spentTokens += t.callTokens;
    t.spentMicros += t.callMicros;
    t.ticket = {
      token: secret(),
      agent: agent.id,
      parents,
      by: u.id,
      until: Math.min(t.deadline, a.end || Infinity, now + 600000),
    };
    await db.save(t);
    return {
      state: 'generate',
      token: t.ticket.token,
      profile,
      language,
      independent,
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
  const src = await db.read(base.source);
  const parents = [...new Set([base.id, t.analysis?.best?.id].filter(Boolean))];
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
