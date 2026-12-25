export function endpoint(value) {
  if (value === 'production') return 'https://forge.aiaimimi.com';
  const url = new URL(value || 'http://127.0.0.1:8791');
  if (
    (url.protocol !== 'https:' &&
      !['http://127.0.0.1', 'http://localhost'].includes(url.protocol + '//' + url.hostname)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.hash ||
    url.search
  )
    throw Error('需要 HTTPS 或本机 origin');
  return url.origin;
}
export async function api(op, body = {}) {
  if (!/^[a-z]+$/.test(op)) throw Error('无效操作');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.FORGE_KEY) headers.Authorization = 'Bearer ' + process.env.FORGE_KEY;
  const r = await fetch(endpoint(process.env.FORGE_URL) + '/api/' + op, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  const data = await r.json();
  if (!r.ok) throw Error(r.status + ': ' + data.error);
  return data;
}
