import { researchNodes } from './experiments.js';
import { handoff } from './relay.js';
import { ensure } from './db.js';
import { currentDirector, directorView } from './director.js';

// Selection must agree with tick, including skipped challengers after the opening.
export async function nextProfile(db, t, a, jobs) {
  const independent = jobs.length < (t.independentRounds || 0) * t.agents.length;
  const relay = t.relay && !independent ? await handoff(db, t, a, jobs) : null;
  if (relay?.stop) return relay;
  const profile = relay?.profile ?? t.agents[jobs.length % t.agents.length];
  const agent = relay?.agent ?? (await db.get('identity', profile.id));
  return { profile, agent, independent, relay };
}

export async function pinnedNode(db, t, a) {
  if (!t.retest) return 'none';
  const { nodes } = await researchNodes(db, await db.get('version', a.version), t.language);
  return (
    nodes.find((n) => n.id === t.retest.node && n.inventory.environment === t.screen.environment)?.status ??
    'unavailable'
  );
}

// A snapshot, never a tick: no settlement, experiment admission or generation ticket.
export async function researchCheck(db, t) {
  if (t.strategy !== 'agent') return { strategy: t.strategy, state: t.state };
  const a = await db.get('arena', t.arena);
  const [node, owner] = await Promise.all([pinnedNode(db, t, a), currentDirector(db, t)]);
  const slots = await Promise.all(
    t.agents.map(async ({ id, model }) => {
      const agent = await db.get('identity', id);
      return {
        model,
        active: !agent.revoked && agent.scope === t.scope && agent.role === 'agent',
        remaining: Math.max(0, a.limit - (a.counts[id] || 0)),
      };
    }),
  );
  const tokens = t.tokens - t.spentTokens,
    micros = t.micros - t.spentMicros;
  const submissions = t.limit - t.jobs.length;
  const deadline = Math.min(t.deadline, a.end || Infinity);
  const issues = [];
  const now = Date.now();
  if (directorView(owner, now)?.status === 'online') issues.push('已有在线 director，请勿重复启动');
  if (t.state !== 'active') issues.push(t.state === 'paused' ? '任务已暂停' : '任务已结束');
  if (t.reason === 'unknown' || t.ticket?.until <= now) issues.push('生成用量待核对，禁止重放');
  else if (t.ticket) issues.push('已有在途生成许可');
  if (a.frozen) issues.push('场次已冻结');
  if (a.start > now) issues.push('场次尚未开始');
  if (deadline <= now + 5000) issues.push('已截止或不足 5 秒安全窗口');
  if (node === 'unavailable') issues.push('固定复测节点离线或环境不匹配');
  if (t.jobs.length > t.history.length) issues.push('上一轮评测或复测尚待 director 结算');
  if (!submissions) issues.push('已到提交上限');
  if (tokens < t.callTokens || micros < t.callMicros) issues.push('剩余预算不足一次完整预留');
  let next;
  if (!issues.length) {
    const jobs = await db.trials(t.scope, t.jobs);
    ensure(jobs.length === t.jobs.length, '实验记录缺失', 503);
    const choice = await nextProfile(db, t, a, jobs);
    if (choice.stop) issues.push(choice.stop === 'noBaseline' ? '没有接力基准' : '没有可用接手者');
    else {
      next = t.agents.indexOf(choice.profile);
      if (!slots[next].active) issues.push('下一位身份不可用');
      if (!slots[next].remaining) issues.push('下一位场次配额已用尽');
    }
  }
  return {
    strategy: t.strategy,
    state: t.state,
    deadline,
    node,
    slots,
    next,
    issues,
    tokens,
    micros,
    submissions,
    callTokens: t.callTokens,
    callMicros: t.callMicros,
  };
}
