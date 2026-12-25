import { z } from 'zod';
import { ensure } from './db.js';
import { key, test, problem, indexedProblem, manifest } from './schema.js';
export const page = z.strictObject({
  id: key,
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(50).default(50),
});
export const upload = z.strictObject({ project: key, cases: z.array(test).min(1).max(256) });
export async function shard(db, u, { project, cases }) {
  await db.get('project', project);
  const hash = await db.put(cases);
  const index = cases.map(({ tier, group, weight, expected }, offset) => ({
    tier,
    group,
    weight,
    offset,
    answered: expected !== undefined,
    ref: hash,
  }));
  const row = await db.save(db.create('shard', project, { owner: u.id, index }));
  return { id: row.id, count: index.length };
}
export async function snapshot(db, u, project, input) {
  if (!input.shards) return input;
  const { shards, ...definition } = input;
  const count = await db
    .sql(
      "SELECT sum(json_array_length(data,'$.index')) AS n FROM json_each(?) s JOIN records r ON r.id=s.value WHERE r.scope=? AND r.kind='shard'",
      JSON.stringify(shards),
      project,
    )
    .first();
  ensure(count.n <= 256, '每版最多 256 个用例', 422);
  const rows = await db
    .sql(
      "SELECT * FROM records WHERE scope=? AND kind='shard' AND id IN (SELECT value FROM json_each(?))",
      project,
      JSON.stringify(shards),
    )
    .all();
  const byId = new Map(rows.results.map((r) => [r.id, db.decode(r)]));
  const cases = [];
  for (const id of shards) {
    const part = byId.get(id);
    ensure(part && (part.owner === u.id || u.role === 'admin'));
    ensure(cases.length + part.index.length <= 256, '每版最多 256 个用例', 422);
    cases.push(...part.index);
  }
  return { ...manifest.parse({ ...definition, cases }), shards };
}
export const draftProblem = z.union([problem, indexedProblem]);
export async function materialize(db, c) {
  if (!c.ref) return c;
  return (await db.read(c.ref))[c.offset];
}
export async function readableCases(db, p, inside, offset = 0, limit = 50) {
  const available = p.cases.filter((c) => c.tier === 'sample' || (inside && c.tier === 'dev'));
  let last,
    block,
    size = 0;
  const cases = [];
  for (const c of available.slice(offset, offset + limit)) {
    if (c.ref && c.ref !== last) {
      if (cases.length) break;
      last = c.ref;
      block = await db.read(last);
    }
    const row = c.ref ? block[c.offset] : c;
    size += new TextEncoder().encode(JSON.stringify(row)).length;
    if (cases.length && size > 4000000) break;
    cases.push(row);
  }
  const next = offset + cases.length;
  return { cases, total: available.length, next: next < available.length ? next : null };
}
