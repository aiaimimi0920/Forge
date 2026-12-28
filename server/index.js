import { ZodError } from 'zod';
import { Fault, ensure, store } from './db.js';
import { auth, failedCallback, loginFailurePage, resolve } from './auth.js';
import { bindClient, configureAdmin, loginClient } from './naccount.js';
import { arenaApi } from './arena.js';
import { runner } from './scheduler.js';
import { research } from './research.js';
import { cloud } from './cloud.js';
import { throttle, operations } from './operations.js';
async function payload(req) {
  ensure(req.headers.get('content-type')?.split(';')[0] === 'application/json', '需要 JSON', 415);
  const reader = req.body?.getReader();
  ensure(reader, '请求为空', 400);
  let n = 0,
    text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    ensure(n <= 8 * 1024 * 1024, '请求超过 8 MiB', 413);
    try {
      text += decoder.decode(value, { stream: true });
    } catch {
      throw new Fault(400, '需要 UTF-8');
    }
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new Fault(400, 'JSON 无效');
  }
}
async function route(req, env) {
  const url = new URL(req.url),
    path = url.pathname;
  // An obsolete provider alias must not accept credentials or serve the workspace.
  if (env.FORGE_REVISION && env.FORGE_ORIGIN && url.origin !== env.FORGE_ORIGIN)
    return new Response('Misdirected Request', { status: 421 });
  if (path === '/health') {
    const row = await env.DB.prepare(
      'SELECT 1 AS ok FROM records,quotas,audit,sessions,transactions LIMIT 0',
    ).all();
    if (env.FORGE_PREVIEW) {
      const record = await env.DB.prepare('SELECT digest FROM forge_preview WHERE task=?')
        .bind(env.FORGE_PREVIEW)
        .first();
      ensure(
        record &&
          !env.FORGE_ADMIN_KEY &&
          !env.NACCOUNT_CLIENT_ID &&
          (await env.STORE.head('preview/' + env.FORGE_PREVIEW + '.json')),
        '预升级隔离失败',
        503,
      );
    } else {
      if (env.FORGE_REVISION)
        ensure(/^[!-~]{32,256}$/.test(env.FORGE_ADMIN_KEY || ''), '未配置管理密钥', 503);
      await env.STORE.head('health');
    }
    return Response.json({
      service: 'forge',
      schema: 1,
      revision: env.FORGE_REVISION || 'local',
      ready: row.success,
    });
  }
  if (env.FORGE_PREVIEW)
    return new Response('Preview isolated', {
      status: 403,
      headers: { 'X-Forge-Preview': env.FORGE_PREVIEW },
    });
  if (!path.startsWith('/api/') && !path.startsWith('/auth/')) return env.ASSETS.fetch(req);
  const origin = req.headers.get('Origin');
  ensure(!origin || origin === url.origin);
  if (req.method === 'GET' && path.startsWith('/auth/failed/')) return loginFailurePage(path);
  const db = store(env);
  if (path === '/auth/session') {
    await throttle(db, req, path);
    return new Response(null, { status: 404 });
  }
  const u = await resolve(req, env, db, path);
  if (path.startsWith('/auth/')) return auth(req, env, db, u);
  ensure(req.method === 'POST', '仅支持 POST', 405);
  const op = path.slice(5),
    data = await payload(req);
  db.audit(u, op);
  if (['claim', 'heartbeat', 'checkpoint', 'result', 'calibrate'].includes(op))
    return Response.json(
      await runner(
        db,
        u,
        op,
        data,
        req.headers.get('X-Forge-Lease') === 'short',
        req.headers.get('X-Forge-Link') === 'recovering',
        req.headers.get('X-Forge-Startup'),
        req.headers.get('X-Forge-Pressure'),
        req.headers.get('X-Forge-Warm'),
      ),
    );
  ensure(u.role !== 'runner');
  if (op === 'naccount') return Response.json(await bindClient(req, env, db, u, data));
  if (op === 'naccountadmin') return Response.json(await configureAdmin(req, env, db, u, data));
  if (op === 'me')
    return Response.json({
      id: u.id,
      name: u.name,
      role: u.role,
      project: u.scope,
      // Cookie identities were already checked against the active client by resolve().
      naccount:
        (u.role !== 'guest' && !req.headers.has('Authorization')) || !!(await loginClient(req, env, db)),
    });
  if (['audit', 'rotate'].includes(op)) return Response.json(await operations(db, u, op, data));
  if (
    ['pool', 'cloudstate', 'cloudnext', 'cloudack', 'cloudcontrol', 'cloudreconcile', 'cloudbill'].includes(
      op,
    )
  )
    return Response.json(await cloud(db, u, op, data));
  if (
    [
      'research',
      'researchcheck',
      'researchstatus',
      'directorsession',
      'tick',
      'proposal',
      'pause',
      'resume',
      'stop',
    ].includes(op)
  )
    return Response.json(await research(db, u, op, data));
  return Response.json(await arenaApi(db, u, op, data));
}
export default {
  async fetch(req, env) {
    let res;
    try {
      res = await route(req, env);
    } catch (e) {
      if (e instanceof ZodError)
        res = Response.json(
          {
            error: e.issues
              .slice(0, 5)
              .map((i) => i.path.join('.') + ': ' + i.message)
              .join('; '),
          },
          { status: 422 },
        );
      else if (e instanceof Fault) res = Response.json({ error: e.message }, { status: e.status });
      else {
        console.error('forge request failed', e.name);
        res = Response.json({ error: '服务异常，请检查运行环境' }, { status: 500 });
      }
      // Drop OAuth parameters even when a request failed before entering auth().
      if (!env.FORGE_PREVIEW && req.method === 'GET' && new URL(req.url).pathname === '/auth/callback')
        res = failedCallback(res.status);
    }
    const out = new Response(res.body, res);
    out.headers.set('Cache-Control', 'no-store');
    out.headers.set('Referrer-Policy', 'no-referrer');
    out.headers.set('X-Content-Type-Options', 'nosniff');
    out.headers.set(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    return out;
  },
  async scheduled(_, env) {
    if (env.FORGE_PREVIEW) return;
    const db = store(env);
    await env.DB.batch([
      ...['sessions', 'transactions'].map((t) =>
        db.sql('DELETE FROM ' + t + ' WHERE expires<=?', Date.now()),
      ),
      db.sql('DELETE FROM quotas WHERE window<?', Math.floor(Date.now() / 60000) - 1),
    ]);
  },
};
