import { z } from 'zod';
import { ensure } from './db.js';
import { key, lang } from './schema.js';
import { fleet } from './units.js';
import { casesFor, compatible, matchingProfile } from './evaluation.js';
import { timingPair } from './timing.js';
import { jobProgress } from './progress.js';
import { rounds } from './experiment-run.js';

const pair = z.strictObject({ base: key, candidate: key });
const start = pair.extend({ node: key });
const lookup = z.strictObject({ id: key });

function view({ id, created, nodeName, state, parts, total, failure, summary }) {
  return { id, created, nodeName, state, completed: Object.keys(parts).length, total, failure, summary };
}

// Source hashes include file and parameter insertion order, notes and ancestry are not inputs.
export async function identical(db, sources) {
  if (sources[0] === sources[1]) return true;
  const [a, b] = await Promise.all(sources.map(db.read));
  return ['files', 'params'].every((k) => {
    const left = a[k] ?? {},
      right = b[k] ?? {};
    return (
      Object.keys(left).length === Object.keys(right).length &&
      Object.keys(left).every((name) => Object.hasOwn(right, name) && left[name] === right[name])
    );
  });
}

export async function eligibleNodes(db, a, p, cases) {
  ensure(
    p.type === 'standard' && !p.checker && p.steps === 1 && !['cloud', 'benchmark'].includes(p.policy),
    '仅支持允许本地执行、无自定义检查器的单段标准题',
    422,
  );
  ensure(cases.length <= 32 && p.timeMs <= 30000, '复测最多 32 个正式测试点，单点时限不超过 30 秒', 422);
  return (await fleet(db, a.scope)).filter(
    (n) =>
      n.location === 'local' &&
      ['idle', 'busy'].includes(n.status) &&
      n.inventory?.environment &&
      !n.inventory.recovering &&
      compatible(a, n) &&
      matchingProfile(a.requirements, n.inventory),
  );
}

export async function researchNodes(db, version, language) {
  ensure(
    version.languages.includes(language) && version.objectives.ms === 'min',
    '需要支持此语言且以耗时最小化为目标的题目',
    422,
  );
  const p = await db.read(version.hash);
  const cases = casesFor(p, 'official');
  const nodes = await eligibleNodes(
    db,
    { scope: version.scope, language, requirements: version.requirements },
    p,
    cases,
  );
  return { nodes, total: rounds * 2 * cases.length };
}

const nodeOption = ({ id, name, busy }) => ({ id, name, busy });

export async function experimentApi(db, user, op, input) {
  if (op === 'researchnodes') {
    const { arena, language } = z.strictObject({ arena: key, language: lang }).parse(input);
    const a = await db.get('arena', arena);
    const { nodes, total } = await researchNodes(db, await db.get('version', a.version), language);
    return { nodes: nodes.map(nodeOption), total };
  }
  if (op === 'experiment' || op === 'cancelexperiment') {
    const run = await db.get('experiment', lookup.parse(input).id);
    if (op === 'cancelexperiment') {
      ensure(['queued', 'running'].includes(run.state), '复测已结束，请刷新记录', 409);
      run.state = 'cancelled';
      run.leases = {};
      await db.save(run);
    }
    if (['queued', 'running'].includes(run.state))
      return { ...view(run), progress: await jobProgress(db, run, Date.now()) };
    return view(run);
  }
  const preview = op === 'experiments';
  const data = (preview ? pair : start).parse(input);
  const [a, b] = await Promise.all([data.base, data.candidate].map((id) => db.get('job', id)));
  ensure(a.stage === 'official', '复测只接受正式通过记录', 422);
  const { problem: p, cases } = await timingPair(db, a, b);
  const nodes = await eligibleNodes(db, a, p, cases);
  if (preview) {
    const { results } = await db
      .sql(
        `SELECT * FROM records WHERE kind='experiment' AND scope=? AND json_extract(data,'$.base')=?
         AND json_extract(data,'$.candidate')=? ORDER BY created DESC,id DESC LIMIT 5`,
        a.scope,
        a.id,
        b.id,
      )
      .all();
    return {
      total: rounds * 2 * cases.length,
      nodes: nodes.map(nodeOption),
      history: results.map(db.decode).map(view),
    };
  }
  const node = nodes.find((n) => n.id === data.node);
  ensure(node, '节点不可用，请重新选择', 409);
  const run = newExperiment(db, user.id, a, b, p, cases, node, await identical(db, [a.source, b.source]));
  await db.saveExperiment(run, node);
  return view(run);
}

export function newExperiment(db, owner, a, b, p, cases, node, same) {
  return db.create('experiment', a.scope, {
    base: a.id,
    candidate: b.id,
    version: a.version,
    owner,
    language: a.language,
    sources: [a.source, b.source],
    identical: same,
    hasFinal: ['final', 'general'].every((tier) => p.cases.some((c) => c.tier === tier)),
    stage: 'experiment',
    nodeName: node.name,
    requirements: {
      ...a.requirements,
      policy: 'local',
      node: node.id,
      environment: node.inventory.environment,
    },
    weights: cases.map((c) => c.weight),
    state: 'queued',
    total: rounds * 2 * cases.length,
    parts: {},
    leases: {},
    attempts: {},
  });
}
