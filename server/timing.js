import { z } from 'zod';
import { ensure } from './db.js';
import { key, label, manifest, problem as definition } from './schema.js';
import { fleet } from './units.js';
import { casesFor, compatible, matchingProfile } from './evaluation.js';
import { weightedAverage } from './score.js';

const lookup = z.strictObject({ id: key });
const copy = lookup.extend({
  rev: z.int().positive(),
  node: key,
  title: label,
  repeat: z.int().min(3).max(10),
});

// A new private draft, not a change to the verified problem, its report or any existing contest.
export async function timingDraft(db, user, op, input) {
  const preview = op === 'timingnodes';
  const data = (preview ? lookup : copy).parse(input);
  const d = await db.get('draft', data.id);
  ensure(preview || data.rev === d.rev, '草稿已变更，请重新选择计时节点', 409);
  const v = d.verification && (await db.get('verification', d.verification));
  ensure(v?.state === 'done' && v.draft === d.id && v.hash === d.hash, '请先完成当前草稿的参考解验题', 409);
  const p = await db.read(d.hash);
  const nodes = (await fleet(db, d.scope)).filter(
    (n) =>
      n.location === 'local' &&
      ['idle', 'busy'].includes(n.status) &&
      n.inventory &&
      matchingProfile(p, n.inventory) &&
      p.languages.every((language) => compatible({ scope: d.scope, language, requirements: p }, n)),
  );
  if (preview)
    return {
      title: d.title,
      rev: d.rev,
      points: p.cases.length,
      nodes: nodes.map(({ id, name, busy }) => ({ id, name, busy })),
    };
  ensure(
    nodes.some((n) => n.id === data.node),
    '计时节点不可用，请重新选择',
    409,
  );
  // As in datasets.snapshot, shard ids sit beside the validated immutable case index.
  const { shards, ...content } = p;
  const next = (shards ? manifest : definition).parse({
    ...content,
    title: data.title,
    policy: 'dedicated',
    node: data.node,
    repeat: data.repeat,
    public: false,
  });
  const draft = db.create('draft', d.scope, {
    owner: user.id,
    title: next.title,
    code: next.code,
    hash: await db.put({ ...next, shards }),
  });
  await db.save(draft);
  return { id: draft.id, rev: draft.rev };
}

// Compare accepted reports in memory. Neither identifiers nor stable aliases
// for the node or its environment belong in the member-facing response.
function placement(left, right, segmented) {
  const parts = [...left, ...right];
  if (parts.some((p) => !p?.unitId || !p.environment)) return 'unknown';
  // A resumed point may include time from a previous lease on another node.
  if (segmented && parts.some((p) => p.retries)) return 'unknown';
  for (const rows of [left, right]) {
    if (rows.some((p) => p.unitId !== rows[0].unitId || p.environment !== rows[0].environment))
      return 'mixed';
  }
  if (left[0].unitId !== right[0].unitId) return 'differentNode';
  return left[0].environment === right[0].environment ? 'same' : 'differentEnvironment';
}

export async function timingPair(db, a, b) {
  ensure(
    a.id !== b.id &&
      a.state === 'done' &&
      b.state === 'done' &&
      ['dev', 'official'].includes(a.stage) &&
      ['scope', 'arena', 'version', 'stage', 'language'].every((k) => a[k] === b[k]),
    '请选择同场、同题目版本、同语言、同阶段的两次开发或正式通过记录',
    422,
  );
  const version = await db.get('version', a.version);
  const problem = await db.read(version.hash);
  const cases = casesFor(problem, a.stage);
  ensure(cases.length && cases.length === a.total && cases.length === b.total, '测试点数量不一致', 409);
  return { problem, cases };
}

export async function compareTiming(db, a, b) {
  const { problem, cases } = await timingPair(db, a, b);
  const [left, right] = [a, b].map((j) => cases.map((_, i) => j.parts[i]));
  const repeat = problem.repeat ?? 1;
  function jitter(parts) {
    if (repeat < 2 || !parts.every((p) => Number.isFinite(p?.metrics?.jitter) && p.metrics.jitter >= 0))
      return null;
    const value = weightedAverage(
      parts,
      (p) => p.metrics.jitter,
      (_, i) => cases[i].weight,
    );
    return Number.isFinite(value) ? value : null;
  }
  return {
    placement: placement(left, right, problem.steps > 1),
    pinned: !!problem.node,
    warmup: problem.type === 'benchmark',
    repeat,
    jitter: { base: jitter(left), candidate: jitter(right) },
  };
}
