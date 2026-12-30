import { jwtVerify, createRemoteJWKSet, errors } from 'jose';
import { Fault, ensure, secret, digest } from './db.js';
import { adminBinding, loginClient } from './naccount.js';
import { throttle } from './operations.js';
const issuer = 'https://auth.aiaimimi.com';
const cookie = (req, name) =>
  req.headers
    .get('cookie')
    ?.split(/; */)
    .find((x) => x.startsWith(name + '='))
    ?.slice(name.length + 1);
const flags = '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=';
const remaining = (expires) => Math.max(0, Math.floor((expires - Date.now()) / 1000));
const admin = { id: 'admin', role: 'admin', name: '管理员' };
const projectSession = (id, client) => id + ':oidc:' + client;
export async function resolve(req, env, db, path = new URL(req.url).pathname) {
  const op = path.startsWith('/auth/') ? path : path.slice(5);
  const header = req.headers.get('Authorization');
  const token = header === null && cookie(req, 'forge');
  if (!token) {
    await throttle(db, req, op);
    if (header === null) return { role: 'guest' };
    ensure(/^Bearer [^ ]{16,256}$/.test(header), '无效访问密钥', 401);
    const hash = await digest(header.slice(7));
    if (env.FORGE_ADMIN_KEY?.length >= 32 && (await digest(env.FORGE_ADMIN_KEY)) === hash) return admin;
    const row = await db
      .sql("SELECT * FROM records WHERE kind='identity' AND json_extract(data,'$.digest')=?", hash)
      .first();
    ensure(row, '密钥失效', 401);
    const user = db.decode(row);
    ensure(!user.revoked && ['agent', 'author', 'member', 'viewer', 'director'].includes(user.role));
    return user;
  }
  // Read the session, public client and project grant in one D1 snapshot. Match
  // only an indexed record ID here; the complete session marker is checked below.
  const lookup = db.sql(
    `SELECT s.identity, i.*, c.data AS clientConfig FROM sessions s
       LEFT JOIN records i ON i.id=substr(s.identity,1,instr(s.identity,':')-1) AND i.kind='identity'
       LEFT JOIN records c ON c.id='naccount-client' AND c.kind='config' AND c.scope='root'
       WHERE changes()=1 AND s.digest=? AND s.expires>?`,
    await digest(token),
    Date.now(),
  );
  const row = await throttle(db, req, op, lookup);
  if (!row) return { role: 'guest' };
  const client = await loginClient(req, env, db, row.clientConfig);
  // Never accept legacy admin:<digest> or project-key sessions, even before expiry.
  if (row.identity.startsWith('naccount-admin:')) {
    const binding = await adminBinding(db, client);
    return row.identity === binding?.identity ? admin : { role: 'guest' };
  }
  if (!row.id || !client || row.identity !== projectSession(row.id, client)) return { role: 'guest' };
  const user = db.decode(row);
  return user.subject && !user.digest && !user.revoked && ['viewer', 'member', 'author'].includes(user.role)
    ? user
    : { role: 'guest' };
}
export async function memberships(db, subject) {
  ensure(typeof subject === 'string' && subject.trim().length > 0);
  const rows = await db
    .sql(
      "SELECT * FROM records WHERE kind='identity' AND json_extract(data,'$.subject')=? AND json_extract(data,'$.revoked') IS NULL ORDER BY created,id",
      subject,
    )
    .all();
  const grants = rows.results.map(db.decode);
  ensure(grants.length && new Set(grants.map((g) => g.scope)).size === grants.length, '请管理员核对主体授权');
  return grants;
}
async function session(db, identity, deadline) {
  const value = secret();
  if (deadline !== undefined) ensure(remaining(deadline) > 0, '登录凭据已过期', 401);
  await db
    .sql(
      'INSERT INTO sessions VALUES(?,?,?)',
      await digest(value),
      identity,
      deadline ?? Date.now() + 28800000,
    )
    .run();
  const seconds = deadline === undefined ? 28800 : remaining(deadline);
  ensure(seconds > 0, '登录凭据已过期', 401);
  return new Response(null, {
    status: 303,
    headers: { location: '/', 'Set-Cookie': 'forge=' + value + flags + seconds },
  });
}
async function discovery() {
  const r = await fetch(issuer + '/.well-known/openid-configuration', { redirect: 'error' });
  ensure(r.ok, '身份服务不可用', 503);
  const d = await r.json();
  ensure(
    d?.issuer === issuer &&
      Array.isArray(d.token_endpoint_auth_methods_supported) &&
      d.token_endpoint_auth_methods_supported.includes('none') &&
      Array.isArray(d.code_challenge_methods_supported) &&
      d.code_challenge_methods_supported.includes('S256') &&
      ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint'].every(
        (k) => typeof d[k] === 'string' && d[k].startsWith(issuer + '/') && !/[?#]/.test(d[k]),
      ),
    '认证配置不匹配',
    503,
  );
  return d;
}
const failures = {
  transaction: [400, '登录请求无效、已过期或已使用，请重新发起登录。'],
  denied: [403, 'NAccount 授权已取消或被拒绝。'],
  identity: [401, '未能验证 NAccount 身份，请重新登录。'],
  access: [403, '没有可用的项目授权，请联系 Forge 管理员核对账号绑定。'],
  limited: [429, '登录请求过于频繁，请稍后重试。'],
  service: [503, '登录服务暂时不可用，请稍后重试。'],
};
const failed = (reason) =>
  new Response(null, { status: 303, headers: { location: '/auth/failed/' + reason } });
function finishCallback(response) {
  response.headers.append('Set-Cookie', 'tx=' + flags + '0');
  return response;
}
export function failedCallback(status) {
  return finishCallback(failed(status === 429 ? 'limited' : 'service'));
}
export function loginFailurePage(path) {
  const reason = path.slice('/auth/failed/'.length);
  ensure(Object.hasOwn(failures, reason));
  const [status, detail] = failures[reason];
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Forge 登录失败</title><h1>登录失败</h1><p>${detail}</p><a href="/">返回 Forge</a></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}
export async function auth(req, env, db, user) {
  const u = new URL(req.url);
  ensure(!req.headers.has('Authorization'));
  if (u.pathname.startsWith('/auth/switch/')) {
    ensure(
      req.method === 'POST' && req.headers.get('Origin') === u.origin && cookie(req, 'forge') && user.subject,
    );
    const target = (await memberships(db, user.subject)).find((g) => u.pathname === '/auth/switch/' + g.id);
    ensure(target && target.id !== user.id);
    const client = await loginClient(req, env, db);
    ensure(client);
    const value = secret();
    const row = await db
      .sql(
        'UPDATE sessions SET digest=?, identity=? WHERE digest=? AND identity=? AND expires>? RETURNING expires',
        await digest(value),
        projectSession(target.id, client),
        await digest(cookie(req, 'forge')),
        projectSession(user.id, client),
        Date.now(),
      )
      .first();
    ensure(row, '会话已变更', 409);
    return new Response(null, {
      status: 204,
      headers: {
        'Set-Cookie': 'forge=' + value + flags + remaining(row.expires),
      },
    });
  }
  if (u.pathname === '/auth/logout') {
    ensure(req.method === 'POST');
    await db.sql('DELETE FROM sessions WHERE digest=?', await digest(cookie(req, 'forge') || '')).run();
    return finishCallback(
      new Response(null, { status: 204, headers: { 'Set-Cookie': 'forge=' + flags + '0' } }),
    );
  }
  ensure(req.method === 'GET');
  const redirect_uri = env.FORGE_ORIGIN + '/auth/callback';
  if (u.pathname === '/auth/login') {
    const client_id = await loginClient(req, env, db);
    ensure(client_id, '未配置 NAccount', 403);
    const d = await discovery(),
      state = secret(),
      verifier = secret(),
      bind = secret();
    await db
      .sql(
        'INSERT INTO transactions VALUES(?,?,?)',
        await digest(JSON.stringify([state, bind])),
        JSON.stringify({ verifier, client_id, redirect_uri }),
        Date.now() + 300000,
      )
      .run();
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
      ),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      state,
      scope: 'openid profile',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: challenge,
    });
    return new Response(null, {
      status: 302,
      headers: {
        location: d.authorization_endpoint + '?' + query,
        'Set-Cookie': 'tx=' + bind + flags + '300',
      },
    });
  }
  ensure(u.pathname === '/auth/callback');
  let response;
  try {
    const client_id = await loginClient(req, env, db);
    response = client_id
      ? await callback(db, u.searchParams, cookie(req, 'tx'), client_id, redirect_uri)
      : failed('transaction');
  } catch (e) {
    if (e instanceof Fault && e.status === 403) response = failed('access');
    else if (e instanceof errors.JOSEError || (e instanceof Fault && e.status === 401))
      response = failed('identity');
    else {
      console.error('forge login failed', e.name);
      response = failed('service');
    }
  }
  return finishCallback(response);
}
async function callback(db, q, bind, client, redirect) {
  if (!bind || q.getAll('state').length !== 1 || !q.get('state')) return failed('transaction');
  const row = await db
    .sql(
      'DELETE FROM transactions WHERE digest=? AND expires>? RETURNING verifier',
      await digest(JSON.stringify([q.get('state'), bind])),
      Date.now(),
    )
    .first();
  if (!row) return failed('transaction');
  const { verifier, client_id, redirect_uri } = JSON.parse(row.verifier);
  if (
    client_id !== client ||
    redirect_uri !== redirect ||
    typeof verifier !== 'string' ||
    !/^[a-f0-9]{64}$/.test(verifier)
  )
    return failed('transaction');
  if (q.has('error'))
    return failed(
      q.getAll('error').length === 1 && q.get('error').trim() && !q.has('code') ? 'denied' : 'transaction',
    );
  if (q.getAll('code').length !== 1 || !q.get('code').trim()) return failed('transaction');
  const d = await discovery();
  const r = await fetch(d.token_endpoint, {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({
      client_id,
      redirect_uri,
      grant_type: 'authorization_code',
      code: q.get('code'),
      code_verifier: verifier,
    }),
  });
  ensure(r.ok, '授权码兑换失败', r.status >= 500 ? 503 : 401);
  const tokens = await r.json();
  ensure(
    typeof tokens?.id_token === 'string' &&
      typeof tokens.access_token === 'string' &&
      tokens.access_token.length > 0 &&
      typeof tokens.token_type === 'string' &&
      tokens.token_type.toLowerCase() === 'bearer',
    '登录凭据无效',
    401,
  );
  const { payload, protectedHeader } = await jwtVerify(
    tokens.id_token,
    createRemoteJWKSet(new URL(d.jwks_uri)),
    {
      issuer,
      audience: client_id,
      algorithms: ['RS256'],
      requiredClaims: ['iat', 'exp', 'sub'],
      maxTokenAge: '5m',
    },
  );
  ensure(
    typeof protectedHeader.kid === 'string' &&
      protectedHeader.kid.trim() &&
      (protectedHeader.typ === undefined || protectedHeader.typ === 'JWT') &&
      (payload.tokenType === undefined || payload.tokenType === 'api_key') &&
      (payload.amr === undefined ||
        (Array.isArray(payload.amr) && payload.amr.every((m) => typeof m === 'string'))) &&
      Number.isSafeInteger(payload.iat) &&
      Number.isSafeInteger(payload.exp) &&
      typeof payload.sub === 'string' &&
      payload.sub.trim() &&
      (!Array.isArray(payload.aud) ||
        (payload.aud.every((a) => typeof a === 'string') &&
          (payload.aud.length === 1 || payload.azp === client_id))) &&
      (payload.azp === undefined || payload.azp === client_id),
    '身份声明无效',
    401,
  );
  const info = await fetch(d.userinfo_endpoint, {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + tokens.access_token },
  });
  ensure(
    info.ok && (await info.json())?.sub === payload.sub,
    '用户信息核对失败',
    info.status >= 500 ? 503 : 401,
  );
  // NAccount currently marks API key ID tokens with amr, not necessarily tokenType.
  const apiKey = payload.amr?.includes('api_key') || payload.tokenType === 'api_key';
  const deadline = apiKey ? Math.min(payload.exp, payload.iat + 300) * 1000 : undefined;
  if (!apiKey) {
    const binding = await adminBinding(db, client_id);
    if (binding && binding.subjectHash === (await digest(payload.sub))) return session(db, binding.identity);
  }
  const matches = await memberships(db, payload.sub);
  return session(db, projectSession(matches[0].id, client_id), deadline);
}
