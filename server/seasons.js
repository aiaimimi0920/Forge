import { ensure } from './db.js';
export async function schedule(db, scope, data) {
  const first = db.create('arena', scope, { ...data, counts: {} });
  if (data.rounds === 1) return db.save(first);
  const duration = data.end - data.start;
  const rounds = Array.from({ length: data.rounds }, (_, i) => {
    const a = i ? db.create('arena', scope, { ...data, counts: {} }) : first;
    return Object.assign(a, {
      series: first.id,
      round: i + 1,
      title: data.title + ' · S' + (i + 1),
      start: data.start + i * duration,
      end: data.end + i * duration,
    });
  });
  return db.save(...rounds);
}
export async function checkAncestor(db, u, j, a, canRead) {
  const origin = j.arena === a.id ? a : await db.get('arena', j.arena);
  ensure(
    origin === a ||
      (a.series &&
        origin.series === a.series &&
        origin.round < a.round &&
        origin.end <= Date.now() &&
        origin.scope === a.scope &&
        j.version === a.version &&
        j.stage === 'official' &&
        j.state === 'done'),
  );
  ensure(
    canRead(j, u, origin) &&
      (j.owner === u.id || u.role === 'admin' || (a.sharing === 'collab' && origin.sharing === 'collab')),
  );
}
export async function lineage(db, u, root, canRead) {
  const seen = new Set(),
    nodes = [],
    queue = [root],
    arenas = new Map();
  while (queue.length && seen.size < 100) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const job = await db.get('job', id);
    if (!arenas.has(job.arena)) arenas.set(job.arena, await db.get('arena', job.arena));
    const a = arenas.get(job.arena);
    if (!canRead(job, u, a) || (job.stage === 'final' && u.role !== 'admin')) {
      ensure(id !== root);
      continue;
    }
    const { parents, state, scores, language, stage, created } = job;
    nodes.push({ id, parents, state, scores, language, stage, created, arena: a.id, round: a.round });
    queue.push(...parents);
  }
  const allowed = new Set(nodes.map((n) => n.id));
  for (const n of nodes) n.parents = n.parents.filter((id) => allowed.has(id));
  return { nodes, truncated: queue.some((id) => !seen.has(id)) };
}
