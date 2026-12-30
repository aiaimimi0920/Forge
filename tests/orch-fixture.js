// Simulate the Orch side of the service contract, never mint a Forge identity.
import { apply } from '../server/orch.js';
import { fleet } from '../server/units.js';
import { choose } from '../../Orchestrator/apps/orch-compute/plan.js';
import { placementHints, competingStart } from '../../Orchestrator/apps/orch-compute/placement.js';
import { setTimeout as wait } from 'node:timers/promises';

export async function unit(db, scope, name, opts = {}) {
  const n = db.create('fixtureUnit', scope, {
    name,
    location: 'local',
    memoryMB: 4096,
    profiles: ['standard'],
    languages: ['python', 'cpp', 'rust'],
    types: [
      'standard',
      'special',
      'interactive',
      'online',
      'optimization',
      'simulation',
      'multi',
      'benchmark',
    ],
    ...opts,
  });
  await db.save(n);
  return n;
}
export async function pendingJobs(db, scopes) {
  const rows = await db
    .sql(
      `SELECT * FROM records WHERE scope IN (SELECT value FROM json_each(?)) AND kind IN ('job','verification','experiment')
 AND json_extract(data,'$.state') IN ('queued','running') ORDER BY created,id`,
      JSON.stringify(scopes),
    )
    .all();
  return rows.results.map(db.decode);
}
export async function publish(db, scope) {
  const nodes = (await db.list('fixtureUnit', scope))
    .filter((n) => !n.revoked && n.trusted !== false && n.inventory && n.seen > Date.now() - 30000)
    .map(
      ({
        id,
        name,
        location,
        memoryMB,
        profiles,
        types,
        languages,
        paused,
        offline,
        inventory,
        calibrations,
        seen,
      }) => ({
        id,
        name,
        location,
        memoryMB,
        types,
        languages,
        calibrations,
        heartbeat: seen,
        status: paused ? 'paused' : offline ? 'offline' : 'idle',
        inventory: { ...inventory, profiles: inventory.profiles.filter((p) => profiles.includes(p)) },
      }),
    );
  const [view] = await db.list('orch', scope);
  await db.save({ ...(view ?? db.create('orch', scope, {}, 'orch:' + scope)), seen: Date.now(), nodes });
}
export async function simulate(db, node, op, data, fast = false, link = false, startup, pressure, warm = '') {
  const { scope, id } = node;
  if (op !== 'claim') {
    const j = (await pendingJobs(db, [scope])).find((j) => j.id === data.job);
    if (j?.leases[data.index]?.unitId !== id) throw Object.assign(Error('stale'), { status: 409 });
    const reply = async () =>
      apply(db, scope, {
        ...data,
        op: { heartbeat: 'renew', checkpoint: 'progress', result: 'complete' }[op],
        task: 'task_test',
      });
    const result = (db.responses ?? Promise.resolve()).then(reply, reply);
    db.responses = result;
    return result;
  }
  const hints = fast && node.location === 'local' ? placementHints(link, startup, pressure) : {};
  const history = {
    slow: competingStart(hints, startup),
    warm:
      fast && node.location === 'local' && /^[a-f0-9-]{36}(:[a-f0-9-]{36}){0,3}$/.test(warm)
        ? warm.split(':').map((job) => ({ job, at: Date.now() }))
        : [],
  };
  for (let i = 0; i < 32; i++)
    try {
      const current = await db.get('fixtureUnit', id);
      const inventory = { dependencies: {}, ...data, ...hints };
      if (JSON.stringify(inventory) !== JSON.stringify(current.inventory) || current.seen < Date.now() - 5000)
        await db.save({ ...current, seen: Date.now(), inventory });
      await publish(db, scope);
      const snapshot = await apply(db, scope, { op: 'sync' }),
        nodes = await fleet(db, scope),
        here = nodes.find((n) => n.id === id);
      if (!here) return null;
      const plan = await choose(snapshot, here, nodes, history);
      if (!plan) return null;
      if (plan.defer) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        continue;
      }
      const input = await apply(db, scope, plan.begin);
      if (input.exhausted) return null;
      return { ...input, token: plan.begin.token, pythonChecked: fast ? plan.pythonChecked : undefined };
    } catch (e) {
      if (e.status !== 409 || i === 31) throw e;
      await wait(i + 1);
    }
}
