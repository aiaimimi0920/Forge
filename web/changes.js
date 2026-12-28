// One bounded change range per file. Trim common ends so inserting a line does
// not turn the entire rest of a solution into a replacement.
const clip = (s) => (s.length > 240 ? s.slice(0, 240) + '…（本行截断）' : s);
function range(before, after) {
  const a = before === undefined ? [] : before.split('\n');
  const b = after === undefined ? [] : after.split('\n');
  let start = 0,
    endA = a.length,
    endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const lines = [];
  function append(rows, end, sign) {
    for (let i = start; i < Math.min(start + 12, end); i++) lines.push(`${sign} ${i + 1} │ ${clip(rows[i])}`);
    if (end - start > 12) lines.push(`… 省略 ${end - start - 12} 行`);
  }
  append(a, endA, '−');
  append(b, endB, '+');
  return lines.join('\n');
}

export function changes(draft, target) {
  const blocks = [];
  const names = new Set([...Object.keys(draft.files), ...Object.keys(target.files)]);
  for (const name of names) {
    const before = Object.hasOwn(draft.files, name) ? draft.files[name] : undefined;
    const after = Object.hasOwn(target.files, name) ? target.files[name] : undefined;
    if (before === after) continue;
    if (blocks.length === 5) {
      blocks.push('… 还有其他文件变更');
      break;
    }
    blocks.push(`${clip(name)}\n${range(before, after)}`);
  }
  for (const [key, title, fallback] of [
    ['params', '参数', {}],
    ['parents', '父版本', []],
    ['note', '版本说明', ''],
  ]) {
    const a = JSON.stringify(draft[key] ?? fallback),
      b = JSON.stringify(target[key] ?? fallback);
    if (a !== b) blocks.push(`${title}\n${range(a, b)}`);
  }
  return blocks.join('\n\n') || '文件、参数、父版本与说明一致，编辑格式或其他字段不同。';
}
