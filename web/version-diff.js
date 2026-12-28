// Keep one selected file in memory as lines. The output contains only edits,
// with line numbers in the respective original files, not the serialized JSON.
export function lineDiff(before, after) {
  const a = before === undefined ? [] : before.split('\n');
  const b = after === undefined ? [] : after.split('\n');
  let i = 0,
    x = a.length,
    y = b.length;
  while (i < x && i < y && a[i] === b[i]) i++;
  while (x > i && y > i && a[x - 1] === b[y - 1]) {
    x--;
    y--;
  }
  const start = i,
    width = y - start + 1,
    size = (x - start + 1) * width;
  // Bound alignment cost even for half a million short lines. In the fallback
  // both sides of the entire changed range remain pageable, without truncation.
  const coarse = x > start && y > start && size > 1000000;
  const runs = [];
  let removed = 0,
    added = 0;
  function emit(sign, from, count) {
    if (!count) return;
    const last = runs.at(-1);
    if (last?.sign === sign && last.from + last.count === from) last.count += count;
    else runs.push({ sign, from, count, offset: removed + added });
    if (sign === '−') removed += count;
    else added += count;
  }
  let j = start;
  if (!coarse && i < x && j < y) {
    const lengths = new Uint16Array(size);
    const at = (row, col) => (row - start) * width + col - start;
    for (let r = x - 1; r >= i; r--)
      for (let c = y - 1; c >= j; c--) {
        const k = at(r, c);
        lengths[k] =
          a[r] === b[c] ? 1 + lengths[k + width + 1] : Math.max(lengths[k + width], lengths[k + 1]);
      }
    while (i < x && j < y) {
      if (a[i] === b[j]) {
        i++;
        j++;
      } else if (lengths[at(i + 1, j)] >= lengths[at(i, j + 1)]) emit('−', i++, 1);
      else emit('+', j++, 1);
    }
  }
  emit('−', i, x - i);
  emit('+', j, y - j);
  const perPage = 60;
  return {
    removed,
    added,
    coarse,
    pages: Math.ceil((removed + added) / perPage),
    page(index) {
      const lines = [],
        offset = index * perPage;
      for (const run of runs) {
        const end = Math.min(run.count, offset + perPage - run.offset);
        for (let n = Math.max(0, offset - run.offset); n < end; n++) {
          const k = run.from + n;
          const text = (run.sign === '−' ? a : b)[k];
          lines.push(`${run.sign} ${k + 1} │ ${text.replaceAll('\r', '␍')}`);
        }
      }
      return lines.join('\n');
    },
  };
}

export function changedFiles(base, candidate) {
  const changes = [];
  const names = new Set([...Object.keys(base.files), ...Object.keys(candidate.files)]);
  for (const name of names) {
    const before = Object.hasOwn(base.files, name) ? base.files[name] : undefined;
    const after = Object.hasOwn(candidate.files, name) ? candidate.files[name] : undefined;
    if (before === after) continue;
    const state = before === undefined ? '新增' : after === undefined ? '删除' : '修改';
    changes.push({ name: `${state} · ${name}`, before, after });
  }
  const metadata = (src) =>
    JSON.stringify(
      {
        language: src.language,
        params: Object.fromEntries(
          Object.keys(src.params ?? {})
            .sort()
            .map((k) => [k, src.params[k]]),
        ),
        parents: src.parents ?? [],
        note: src.note ?? '',
      },
      null,
      2,
    );
  const before = metadata(base),
    after = metadata(candidate);
  if (before !== after) changes.push({ name: '语言、参数与版本信息', before, after });
  return changes;
}
