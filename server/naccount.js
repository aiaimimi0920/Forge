import { z } from 'zod';
import { digest, ensure } from './db.js';
import { subject } from './schema.js';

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

export async function loginClient(req, env, db, stored) {
  if (!trustedOrigin(req, env)) return;
  if (env.NACCOUNT_CLIENT_ID) return client.safeParse(env.NACCOUNT_CLIENT_ID).data;
  // null is a known missing binding in the session snapshot; undefined means not read yet.
  if (stored === undefined) {
    const row = await db
      .sql("SELECT data FROM records WHERE kind='config' AND scope='root' AND id=?", key)
      .first();
    stored = row?.data;
  }
  if (!stored) return;
  const config = JSON.parse(stored);
  if (config.callback === env.FORGE_ORIGIN + '/auth/callback') return client.parse(config.clientId);
}

// Out-of-band provisioning only. Never promote a project session by switching grants.
const adminKey = 'naccount-admin';
const change = z.strictObject({
  rev: z.int().nonnegative(),
  subject: subject.nullable(),
});
async function adminRecord(db) {
  const row = await db
    .sql("SELECT * FROM records WHERE kind='config' AND scope='root' AND id=?", adminKey)
    .first();
  return row ? db.decode(row) : db.create('config', 'root', {}, adminKey);
}
export async function configureAdmin(req, env, db, user, input) {
  ensure(user.role === 'admin' && req.headers.has('Authorization') && trustedOrigin(req, env));
  const clientId = await loginClient(req, env, db);
  ensure(clientId, '请先绑定 NAccount 应用', 409);
  const record = await adminRecord(db);
  if (!z.strictObject({}).safeParse(input).success) {
    const { rev, subject } = change.parse(input);
    ensure(record.rev === rev, '管理员配置已变化，请重新核对', 409);
    ensure(subject ? !record.subjectHash : record.subjectHash, '请核对绑定状态，更换管理员前需先撤销', 409);
    record.subjectHash = subject ? await digest(subject) : null;
    record.clientId = clientId;
    await db.save(record);
  }
  return {
    rev: record.rev,
    bound: !!record.subjectHash,
    active: !!record.subjectHash && record.clientId === clientId,
  };
}
export async function adminBinding(db, clientId) {
  const record = await adminRecord(db);
  if (clientId && record.subjectHash && record.clientId === clientId)
    return { identity: adminKey + ':' + record.rev, subjectHash: record.subjectHash };
}
