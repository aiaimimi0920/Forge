// Work only with the summaries already visible to this user. A report opened
// later must not compare itself against a submission from the future.
export function previousRuns(job, history) {
  if (job.stage === 'final' || job.state !== 'done') return [];
  return history.filter(
    (j) =>
      j.id !== job.id &&
      j.owner === job.owner &&
      sameTrack(j, job) &&
      j.state === 'done' &&
      j.created < job.created &&
      j.finished <= job.created,
  );
}

export function sameTrack(a, b) {
  return a.arena === b.arena && a.version === b.version && a.language === b.language && a.stage === b.stage;
}

export function personalBests(job, history, objectives) {
  if (job.stage === 'final' || job.state !== 'done') return [];
  return metricRows(job, previousRuns(job, history), objectives);
}

export function recentTrend(job, history) {
  const earlier = previousRuns(job, history);
  if (!earlier.length) return [];
  earlier.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  return [...earlier.slice(-9), job];
}

export function pairMetrics(base, candidate, objectives) {
  if (
    !sameTrack(base, candidate) ||
    base.id === candidate.id ||
    base.state !== 'done' ||
    candidate.state !== 'done' ||
    candidate.stage === 'final'
  )
    return [];
  return metricRows(candidate, [base], { p95: 'min', p99: 'min', jitter: 'min', ...objectives });
}

function metricRows(job, earlier, objectives) {
  const directions = { score: 'max', ms: 'min', memory: 'min', cpu: 'min', ...objectives };
  return Object.entries(directions).flatMap(([key, direction]) => {
    const value = job.scores?.[key];
    if (!Number.isFinite(value)) return [];
    const sign = direction === 'min' ? -1 : 1;
    let best;
    for (const j of earlier) {
      const n = j.scores?.[key];
      if (!Number.isFinite(n)) continue;
      if (!best || (n - best.value) * sign > 0 || (n === best.value && j.id < best.id))
        best = { id: j.id, value: n };
    }
    const delta = best ? value - best.value : undefined;
    return [{ key, value, direction, best, delta, improved: best && delta * sign > 0 }];
  });
}

// evaluator/judge.py compares Python str.split() tokens and saves at most 2,000
// Unicode code points of actual output. Never infer a missing suffix from a preview.
export function mismatch(expected, actual) {
  const clipped = [...actual].length >= 2000;
  if (expected == null) return { clipped };
  const token = /[^\p{White_Space}\u001c-\u001f]+/gu;
  const wanted = expected.matchAll(token);
  let index = 1;
  for (const match of actual.matchAll(token)) {
    const a = match[0];
    const b = wanted.next().value?.[0];
    if (b === undefined) return { clipped, index, reason: '多余输出' };
    if (clipped && match.index + a.length === actual.length && b.startsWith(a)) return { clipped };
    if (a !== b) return { clipped, index, reason: '内容不同' };
    index++;
  }
  if (!clipped && !wanted.next().done) return { clipped, index, reason: '缺少输出' };
  return { clipped };
}

export function guidance(job) {
  if (job.state !== 'failed') return '';
  const hints = {
    wrong:
      job.stage === 'official'
        ? '请在开发测试中复查边界条件和输出格式，确认后再正式提交。'
        : '请核对题目要求、边界条件和输出格式。',
    compile: '请检查所选语言、入口文件和编译依赖。',
    runtime: '请检查输入解析、索引边界和未处理的异常。',
    timeout: '请检查循环终止条件和大输入下的时间复杂度。',
    memory: '请检查大数组、递归深度和中间数据副本。',
    output: '请移除调试输出，检查是否有循环重复打印。',
    infra: '执行环境异常，未回报的测试点不计入已处理数。请联系管理员检查节点。',
  };
  return hints[job.failure] ?? '';
}

// Details may be paginated. Never present one page's maximum as a job-wide one,
// or treat the judge's zero placeholders on failure as measured performance.
export function hotspots(rows) {
  const passed = rows.filter((d) => d.status === 'ok');
  const hints = [];
  for (const [key, label, unit] of [
    ['ms', '耗时最长', 'ms'],
    ['memory', '内存最高', 'KiB'],
  ]) {
    const values = passed.map((d) => d[key]);
    const max = Math.max(...values);
    if (!(max > Math.min(...values))) continue;
    const matches = passed.filter((d) => d[key] === max);
    hints.push({ label, unit, value: max, index: matches[0].index, count: matches.length });
  }
  return hints;
}
