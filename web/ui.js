export const $ = (selector) => document.querySelector(selector),
  json = (x) => JSON.stringify(x, null, 2);
export const esc = (x) =>
  String(x ?? '—')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
export const fmt = (n) => (typeof n === 'number' ? Number(n.toFixed(3)) : '—'),
  short = (id) => id.slice(0, 8);
export const opts = (items) =>
  items
    .map((i) => {
      const [value, text] = Array.isArray(i) ? i : [i, i];
      return '<option value="' + esc(value) + '">' + esc(text) + '</option>';
    })
    .join('');
export const btn = (action, label, id = '', cls = '') =>
  '<button type="button" class="' +
  cls +
  '" data-action="' +
  action +
  '" data-id="' +
  esc(id) +
  '">' +
  esc(label) +
  '</button>';
export const empty = (text) => '<div class="empty">' + esc(text) + '</div>';
export const bar = (title, actions = '') =>
  '<div class="bar"><h2>' + esc(title) + '</h2><div class="actions">' + actions + '</div></div>';
export function table(headers, rows, message = '暂无记录') {
  if (!rows.length) return empty(message);
  return (
    '<div class="board"><table><thead><tr>' +
    headers.map((x) => '<th>' + esc(x) + '</th>').join('') +
    '</tr></thead><tbody>' +
    rows.map((row) => '<tr>' + row.map((x) => '<td>' + x + '</td>').join('') + '</tr>').join('') +
    '</tbody></table></div>'
  );
}
export const field = (name, title, value = '', type = 'text') =>
  '<label>' +
  esc(title) +
  (Array.isArray(type)
    ? '<select name="' + name + '">' + opts(type) + '</select>'
    : type === 'json' || type === 'code'
      ? '<textarea spellcheck="false" required name="' +
        name +
        '">' +
        esc(type === 'json' ? json(value) : value) +
        '</textarea>'
      : '<input name="' + name + '" type="' + type + '" value="' + esc(value) + '" required>') +
  '</label>';
export async function request(path, data) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (res.status === 204) return;
  const r = await res.json();
  if (!res.ok) throw Error(r.error || res.status);
  return r;
}
export const api = (op, data = {}) => request('/api/' + op, data);
export const show = (title, obj) =>
  modal(title, '<pre>' + esc(typeof obj === 'string' ? obj : json(obj)) + '</pre>');
export function modal(title, html, submit, label = '确认') {
  const d = $('dialog'),
    form = $('form'),
    save = $('#save');
  $('#title').textContent = title;
  $('#fields').innerHTML = html;
  d.scrollTop = 0;
  $('#issue').textContent = '';
  save.hidden = !submit;
  save.textContent = label;
  save.disabled = false;
  if (!d.open) d.showModal();
  d.querySelector('input,textarea,select')?.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!submit || save.disabled) return;
    save.disabled = true;
    const handler = form.onsubmit;
    try {
      await submit(Object.fromEntries(new FormData(form)));
      if (form.onsubmit === handler) d.close();
    } catch (err) {
      if (form.onsubmit === handler) $('#issue').textContent = err.message;
    } finally {
      if (form.onsubmit === handler) save.disabled = false;
    }
  };
}
$('#close').onclick = $('#back').onclick = () => $('dialog').close();
export function download(name, obj) {
  const a = document.createElement('a');
  a.download = name;
  a.href = URL.createObjectURL(new Blob([json(obj)], { type: 'application/json' }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function diff(left, right) {
  const a = left.split('\n'),
    b = right.split('\n');
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) =>
    a[i] === b[i] ? '  ' + (a[i] || '') : '− ' + (a[i] ?? '') + '\n+ ' + (b[i] ?? ''),
  ).join('\n');
}
