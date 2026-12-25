import { z } from 'zod';
import { fleet } from './fleet.js';
import { ensure, id } from './db.js';
import { admin } from './arena.js';
import { compatible, matchingProfile } from './scheduler.js';
import { key, pos } from './schema.js';
const slug = z.string().regex(/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/);
const policy = z.strictObject({
  project: key,
  expires: pos,
  creditMicros: pos,
  budgetMicros: pos,
  idleSeconds: pos.min(60),
  pool: z
    .array(
      z.strictObject({
        node: key,
        projectId: slug,
        zone: slug,
        instance: slug,
        instanceId: z.string().regex(/^[0-9]{1,25}$/),
        maxSeconds: pos.max(86400),
        reserveMicros: pos,
      }),
    )
    .min(1)
    .max(10),
});
export function decide(p, vm, now, need, busy) {
  const expired =
    now >= p.expires ||
    !p.statement ||
    p.needsReceipt ||
    now >= p.statement.validUntil ||
    p.statement.billedMicros > p.spent ||
    p.statement.balanceMicros === 0;
  if (vm.phase === 'pending' || vm.phase === 'unknown') return null;
  if (vm.phase === 'running')
    return p.paused ||
      expired ||
      now >= vm.stopAt ||
      (!need && !busy && now - vm.lastBusy >= p.idleSeconds * 1000)
      ? 'stop'
      : null;
  return !p.paused &&
    vm.phase === 'stopped' &&
    need &&
    !expired &&
    now + vm.maxSeconds * 1000 <= p.expires &&
    now + vm.maxSeconds * 1000 <= p.statement.validUntil &&
    p.spent - p.statement.reservedAt + vm.reserveMicros <= p.statement.balanceMicros &&
    p.spent + vm.reserveMicros <= Math.min(p.budgetMicros, p.creditMicros)
    ? 'start'
    : null;
}
export async function cloud(db, u, op, x) {
  if (op === 'cloudbill') {
    admin(u);
    const { project, rev, ...statement } = z
      .strictObject({
        project: key,
        rev: pos,
        asOf: pos,
        validUntil: pos,
        billedMicros: z.int().nonnegative(),
        balanceMicros: z.int().nonnegative(),
        receipt: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(x);
    const p = await db.get('pool', 'cloud:' + project);
    ensure(
      p.rev === rev && p.paused && p.pool.every((vm) => vm.phase === 'stopped'),
      '仅允许在暂停且全部已停机时核账',
      409,
    );
    ensure(
      statement.asOf > Date.now() - 86400000 &&
        statement.asOf <= Date.now() &&
        statement.asOf > (p.statement?.asOf || 0) &&
        statement.validUntil > Date.now() &&
        statement.validUntil <= statement.asOf + 86400000 &&
        statement.billedMicros >= (p.statement?.billedMicros || 0) &&
        statement.receipt !== p.statement?.receipt &&
        p.pool.every((vm) => statement.asOf >= Math.max(vm.lastBusy || 0, vm.confirmedAt || 0)),
      '账单时间、累计费用或凭证无效',
      422,
    );
    p.statement = { ...statement, reservedAt: p.spent };
    p.needsReceipt = false;
    await db.save(
      p,
      db.create('statement', project, p.statement, 'bill:' + project + ':' + statement.receipt),
    );
    return p;
  }
  if (op === 'pool') {
    admin(u);
    const p = policy.parse(x);
    ensure(
      p.expires > Date.now() &&
        new Set(p.pool.map((vm) => vm.instanceId)).size === p.pool.length &&
        new Set(p.pool.map((vm) => vm.node)).size === p.pool.length,
      '配置无效',
      422,
    );
    for (const vm of p.pool) {
      const n = await db.get('identity', vm.node);
      ensure(
        n.scope === p.project && n.location === 'cloud' && n.role === 'runner' && n.trusted && !n.revoked,
      );
      vm.phase = 'stopped';
    }
    const pool = db.create('pool', p.project, { ...p, spent: 0, paused: true }, 'cloud:' + p.project);
    return db.save(pool);
  }
  if (op === 'cloudcontrol') {
    admin(u);
    const c = z
      .strictObject({
        project: key,
        rev: pos,
        paused: z.boolean(),
        creditMicros: z.int().nonnegative(),
        budgetMicros: z.int().nonnegative(),
        expires: pos,
      })
      .parse(x);
    const pool = await db.get('pool', 'cloud:' + c.project);
    ensure(c.rev === pool.rev, '云池已变化，请刷新', 409);
    ensure(
      c.paused ||
        (c.expires > Date.now() &&
          Math.min(c.creditMicros, c.budgetMicros) >= pool.spent &&
          pool.statement &&
          !pool.needsReceipt &&
          pool.statement.validUntil > Date.now() &&
          pool.statement.billedMicros <= pool.spent &&
          pool.statement.balanceMicros > 0 &&
          pool.pool.every((v) => !['pending', 'unknown'].includes(v.phase))),
      '请先核对账单、预算和未确认操作',
      409,
    );
    Object.assign(pool, c);
    return db.save(pool);
  }
  if (op === 'cloudreconcile') {
    admin(u);
    const c = z
      .strictObject({
        project: key,
        operation: key,
        instanceId: z.string().regex(/^[0-9]{1,25}$/),
        outcome: z.enum(['running', 'stopped']),
        rev: pos,
      })
      .parse(x);
    const pool = await db.get('pool', 'cloud:' + c.project);
    const vm = pool.pool.find((v) => v.operation === c.operation && v.instanceId === c.instanceId);
    ensure(
      c.rev === pool.rev &&
        pool.paused &&
        vm &&
        (vm.phase === 'unknown' || (vm.phase === 'pending' && Date.now() - vm.requested > 900000)),
      '需先暂停并核对未决操作',
      409,
    );
    vm.phase = c.outcome;
    pool.needsReceipt = true;
    vm.confirmedAt = Date.now();
    if (vm.phase === 'running') vm.stopAt = Date.now();
    return db.save(pool);
  }
  const input = (
    op === 'cloudack'
      ? z.strictObject({ project: key, operation: key, outcome: z.enum(['running', 'stopped', 'unknown']) })
      : z.strictObject({ project: key })
  ).parse(x);
  ensure(u.role === 'admin' || (u.role === 'director' && u.scope === input.project));
  const p = await db.get('pool', 'cloud:' + input.project);
  if (op === 'cloudstate') return p;
  if (op === 'cloudack') {
    const vm = p.pool.find((v) => v.operation === input.operation && v.phase === 'pending');
    ensure(vm, '操作已失效', 409);
    ensure(input.outcome === 'unknown' || input.outcome === (vm.action === 'start' ? 'running' : 'stopped'));
    vm.phase = input.outcome;
    vm.lastBusy = Date.now();
    if (vm.phase === 'unknown') p.paused = true;
    if (vm.phase === 'running') {
      vm.startedAt = vm.lastBusy;
      vm.starts = (vm.starts || 0) + 1;
    } else if (vm.phase === 'stopped' && vm.startedAt) {
      vm.observedMs = (vm.observedMs || 0) + Math.max(0, vm.lastBusy - vm.startedAt);
      delete vm.startedAt;
    }
    await db.save(p);
    return { phase: vm.phase };
  }
  const now = Date.now(),
    nodes = await fleet(db, p.scope, now),
    jobs = (
      await db
        .sql(
          "SELECT * FROM records WHERE scope=? AND kind='job' AND json_extract(data,'$.state') IN ('queued','running') ORDER BY created",
          p.scope,
        )
        .all()
    ).results.map(db.decode);
  const demand = jobs.flatMap((j) =>
    Array.from(
      {
        length: Math.min(
          j.total - Object.keys(j.parts).length - Object.values(j.leases).filter((l) => l.until > now).length,
          10,
        ),
      },
      () => j,
    ),
  );
  const busy = (node) =>
    jobs.some((j) => Object.values(j.leases).some((l) => l.runner === node && l.until > now));
  for (const n of nodes) {
    if (n.location !== 'local' || n.status !== 'idle') continue;
    const i = demand.findIndex(
      (j) =>
        j.requirements.policy !== 'preferCloud' &&
        compatible(j, n) &&
        n.inventory &&
        matchingProfile(j.requirements, n.inventory),
    );
    if (i >= 0) demand.splice(i, 1);
  }
  let changed = false;
  for (const vm of [...p.pool].sort(
    (a, b) => Number(b.phase === 'running') - Number(a.phase === 'running'),
  )) {
    const node = nodes.find((n) => n.id === vm.node),
      used = busy(vm.node),
      index = demand.findIndex((j) => node && compatible(j, node));
    if (index >= 0 && !used && vm.phase === 'running') demand.splice(index, 1);
    if (vm.phase === 'running' && (used || index >= 0)) {
      vm.lastBusy = now;
      changed = true;
    }
    const action =
      vm.phase === 'running' && (!node || node.revoked || !node.trusted)
        ? 'stop'
        : decide(p, vm, now, index >= 0, used);
    if (action === 'start' && p.pool.some((v) => ['unknown', 'pending'].includes(v.phase))) continue;
    if (!action) continue;
    if (action === 'start') {
      p.spent += vm.reserveMicros;
      vm.stopAt = now + vm.maxSeconds * 1000;
    }
    Object.assign(vm, { operation: id(), phase: 'pending', action, requested: now });
    await db.save(p);
    return vm;
  }
  if (changed) await db.save(p);
  return null;
}
