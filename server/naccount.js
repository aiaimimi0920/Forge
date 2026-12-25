import { z } from 'zod';
import { ensure } from './db.js';

const client = z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/);
const key = 'naccount-client';

function trustedOrigin(req, env) {
  const url = new URL(req.url);
  return url.protocol === 'https:' && env.FORGE_ORIGIN === url.origin;
}

// SpringBok keeps the initial configuration immutable. A public client can be
// registered after the final Worker URL is known, never by a browser session.
export async function bindClient(req, env, db, user, data) {
  ensure(user.role === 'admin' && req.headers.has('Authorization') && trustedOrigin(req, env));
  ensure(!env.NACCOUNT_CLIENT_ID, '部署已指定客户端', 409);
  const { clientId, callback } = z.strictObject({ clientId: client, callback: z.string() }).parse(data);
  ensure(callback === env.FORGE_ORIGIN + '/auth/callback', '回调地址必须与本站一致', 422);
  await db.save(db.create('config', 'root', { clientId, callback }, key));
  return { configured: true, callback };
}

export async function loginClient(req, env, db) {
  if (!trustedOrigin(req, env)) return;
  if (env.NACCOUNT_CLIENT_ID) return client.safeParse(env.NACCOUNT_CLIENT_ID).data;
  const row = await db
    .sql("SELECT data FROM records WHERE kind='config' AND scope='root' AND id=?", key)
    .first();
  if (!row) return;
  const config = JSON.parse(row.data);
  if (config.callback === env.FORGE_ORIGIN + '/auth/callback') return client.parse(config.clientId);
}
