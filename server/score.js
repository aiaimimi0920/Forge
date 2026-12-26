import { ensure } from './db.js';
export function weightedAverage(rows, value, weight) {
  return (
    rows.reduce((sum, row, i) => sum + value(row) * weight(row, i), 0) /
    rows.reduce((sum, row, i) => sum + weight(row, i), 0)
  );
}
export function summarize(cases, results, objectives) {
  ensure(cases.length && cases.length === results.length, '缺少结果', 400);
  const weighted = (fn) => weightedAverage(results, fn, (_, i) => cases[i].weight);
  const scores = {
    score: weighted((r) => r.score),
    ms: weighted((r) => r.ms),
    cpu: weighted((r) => r.cpu),
    memory: Math.max(...results.map((r) => r.memory)),
    p95: weighted((r) => r.p95),
    p99: weighted((r) => r.p99),
  };
  for (const name of Object.keys(objectives))
    if (!Object.hasOwn(scores, name)) scores[name] = weighted((r) => r.metrics[name]);
  ensure(Object.values(scores).every(Number.isFinite), '评分指标不完整', 422);
  const groups = {};
  for (const g of new Set(cases.map((t) => t.group))) {
    const idx = cases.flatMap((t, i) => (t.group === g ? [i] : []));
    Object.defineProperty(groups, g, {
      enumerable: true,
      value: weightedAverage(
        idx,
        (i) => results[i].score,
        (i) => cases[i].weight,
      ),
    });
  }
  return { scores, groups };
}
export function board(jobs, objectives) {
  const rows = jobs
    .filter((x) => x.stage === 'official' && x.state === 'done')
    .map(({ id, name, scores, created, language }) => ({ id, name, scores, created, language }));
  const cmp = (a, b, k) => (a.scores[k] - b.scores[k]) * (objectives[k] === 'min' ? -1 : 1);
  const dominates = (a, b) =>
    Object.keys(objectives).every((k) => cmp(a, b, k) >= 0) &&
    Object.keys(objectives).some((k) => cmp(a, b, k) > 0);
  const ranks = Object.fromEntries(
    Object.keys({ ...objectives, score: 'max' }).map((k) => [
      k,
      [...rows].sort((a, b) => cmp(b, a, k)).map((x) => x.id),
    ]),
  );
  return {
    rows: rows.sort((a, b) => b.scores.score - a.scores.score),
    ranks,
    pareto: rows.filter((x) => !rows.some((y) => dominates(y, x))).map((x) => x.id),
  };
}
