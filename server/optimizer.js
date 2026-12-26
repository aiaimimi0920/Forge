// The weights express explicit tradeoffs in the problem's native units.
export function utility(scores, t) {
  if (!scores) return -1e13;
  if (!t.weights) return scores[t.objective] * t.sign;
  return Object.entries(t.weights).reduce(
    (sum, [k, w]) => sum + w * scores[k] * (t.directions[k] === 'min' ? -1 : 1),
    0,
  );
}
export function trial(group, t) {
  const keys = Object.keys(t.weights || { [t.objective]: 1 });
  const scores = group.every((j) => j.state === 'done')
    ? Object.fromEntries(keys.map((k) => [k, group.reduce((s, j) => s + j.scores[k], 0) / group.length]))
    : null;
  return {
    id: group[0].id,
    params: group[0].params,
    samples: group.map((j) => j.id),
    scores,
    value: utility(scores, t),
  };
}
export function frontier(history, directions) {
  if (!directions) return [];
  const rows = history.filter((h) => h.scores);
  const keys = Object.keys(directions);
  const diff = (a, b, k) => (a.scores[k] - b.scores[k]) * (directions[k] === 'min' ? -1 : 1);
  return rows
    .filter(
      (b) => !rows.some((a) => keys.every((k) => diff(a, b, k) >= 0) && keys.some((k) => diff(a, b, k) > 0)),
    )
    .map((h) => h.id);
}
// Discrete search space. Deterministic tie breaking keeps resumed runs reproducible.
export function choices(space) {
  let rows = [{}];
  for (const [k, values] of Object.entries(space))
    rows = rows.flatMap((row) => values.map((v) => ({ ...row, [k]: v })));
  return rows;
}
export function ablate(space) {
  const base = Object.fromEntries(Object.entries(space).map(([k, v]) => [k, v[0]]));
  return [
    base,
    ...Object.entries(space).flatMap(([k, v]) => v.slice(1).map((value) => ({ ...base, [k]: value }))),
  ];
}
export function select(space, strategy, history, random = Math.random) {
  const rows = strategy === 'ablation' ? ablate(space) : choices(space),
    keys = Object.keys(space);
  const remaining = rows.filter((r) => !history.some((h) => keys.every((k) => h.params[k] === r[k])));
  if (!remaining.length) return null;
  if (strategy === 'grid' || strategy === 'ablation') return remaining[0];
  if (strategy === 'random' || !history.length) return remaining[Math.floor(random() * remaining.length)];
  const dist = (a, b) =>
    keys.reduce((s, k) => s + ((a[k] - b[k]) / (Math.max(...space[k]) - Math.min(...space[k]) || 1)) ** 2, 0);
  const best = [...history].sort((a, b) => b.value - a.value);
  if (strategy === 'evolution') {
    const child = Object.fromEntries(
      keys.map((k) => [k, best[random() < 0.5 ? 0 : Math.min(1, best.length - 1)].params[k]]),
    );
    return remaining.sort((a, b) => dist(a, child) - dist(b, child))[0];
  }
  // Gaussian-process posterior (RBF covariance, Cholesky solve) and upper confidence bound.
  const samples = history.slice(-64),
    kernel = (x, y) => Math.exp(-2 * dist(x, y));
  const L = [];
  const dot = (x, y) => x.reduce((s, v, i) => s + v * y[i], 0);
  for (const [i, a] of samples.entries()) {
    const row = [];
    for (let j = 0; j < i; j++) row.push((kernel(a.params, samples[j].params) - dot(row, L[j])) / L[j][j]);
    row.push(Math.sqrt(Math.max(1e-9, 1.0001 - dot(row, row))));
    L.push(row);
  }
  function solve(y) {
    const x = [];
    for (let i = 0; i < L.length; i++) x.push((y[i] - dot(x, L[i])) / L[i][i]);
    return x;
  }
  const min = best.at(-1).value,
    span = best[0].value - min || 1;
  const target = solve(samples.map((h) => (h.value - min) / span));
  let chosen,
    high = -Infinity;
  for (const r of remaining) {
    const v = solve(samples.map((h) => kernel(h.params, r)));
    const ucb = dot(v, target) + 1.5 * Math.sqrt(Math.max(0, 1 - dot(v, v)));
    if (ucb > high) {
      high = ucb;
      chosen = r;
    }
  }
  return chosen;
}
export function analyze(history, space) {
  // Failed trials still consume patience, but can never seed a final evaluation.
  const best = history.reduce((a, h) => (h.scores && (!a || a.value < h.value) ? h : a), null);
  const sensitivity = {};
  for (const [k, vs] of Object.entries(space))
    sensitivity[k] = vs.map((value) => {
      const rows = history.filter((h) => h.params[k] === value);
      return {
        value,
        n: rows.length,
        mean: rows.length ? rows.reduce((s, h) => s + h.value, 0) / rows.length : null,
      };
    });
  return {
    best,
    sensitivity,
    regressed: history.length > 1 && history.at(-1).value < history.at(-2).value,
    stale: best ? history.length - 1 - history.indexOf(best) : Math.max(0, history.length - 1),
  };
}
