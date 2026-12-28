import { ensure } from './db.js';

// A relay starts from the problem, not an existing author's source. Budget for
// the entire opening and at least one handoff, even if every call uses its cap.
export function validateRelay(c, arena) {
  ensure(
    c.strategy === 'agent' &&
      !c.base &&
      arena.sharing === 'collab' &&
      c.retest &&
      c.agents.length >= 2 &&
      c.independentRounds > 0,
    '接力优化需从协作研发场次的题面开始，开启自动复测，至少两个 Agent 且每人至少独立探索一次',
    422,
  );
  const opening = c.independentRounds * c.agents.length;
  ensure(
    c.limit > opening &&
      c.retest.limit >= opening &&
      Math.floor(c.tokens / c.callTokens) > opening &&
      Math.floor(c.micros / c.callMicros) > opening,
    `请为独立探索和首次接力预留至少 ${opening + 1} 次提交及调用预算、${opening} 组复测`,
    422,
  );
  ensure(
    c.agents.every(({ id }) => (arena.counts[id] || 0) + c.independentRounds <= arena.limit) &&
      c.agents.filter(({ id }) => (arena.counts[id] || 0) + c.independentRounds < arena.limit).length >= 2,
    '请至少为两个 Agent 保留独立探索后的接力配额',
    422,
  );
}

// Reconstruct the cursor from committed jobs only. A poll, pause or rejected
// proposal must not rotate the roster. A leader never challenges its own entry.
export async function handoff(db, task, arena, jobs) {
  ensure(arena.sharing === 'collab');
  const parent = task.screen.leader;
  if (!parent) return { stop: 'noBaseline' };
  const leader = jobs.find((j) => j.id === parent);
  ensure(leader?.state === 'done' && leader.scores.score === 1, '接力基准缺失', 409);
  const roster = task.agents;
  const last = roster.findIndex((p) => p.id === jobs.at(-1).owner);
  for (let i = 1; i <= roster.length; i++) {
    const profile = roster[(last + i) % roster.length];
    if (profile.id === leader.owner || (arena.counts[profile.id] || 0) >= arena.limit) continue;
    const agent = await db.get('identity', profile.id);
    if (agent.revoked || agent.role !== 'agent' || agent.scope !== task.scope) continue;
    return { profile, agent, parent };
  }
  return { stop: 'noChallenger' };
}

// Only the result of the winning comparison is needed by the next proposer.
// Do not forward runner identities, environment, case data or other agents' notes.
export function relayBrief(task, parent) {
  const { outcome, reduction, wins } = task.history.find((h) => h.id === parent).review;
  return outcome === 'faster' ? { parent, outcome, reduction, wins } : { parent, outcome };
}
