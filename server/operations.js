import { z } from 'zod';
import { digest, ensure, secret } from './db.js';
import { key, pos } from './schema.js';
export async function throttle(db, req, op, sessionLookup) {
  const isAuth = op.startsWith('/auth/');
  const credential = req.headers.get('authorization');
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const isHeavy = [
    'draft',
    'shard',
    'submit',
    'verifydraft',
    'startexperiment',
    'proposal',
    'access',
    'rotate',
    'orch-binding',
  ].includes(op);
  const principal = await digest(JSON.stringify([ip, isAuth ? 'auth' : isHeavy ? 'write' : 'api']));
  const window = Math.floor(Date.now() / 60000);
  const limit = isAuth ? 30 : isHeavy ? 120 : credential ? 1800 : 600;
  const quota = db.sql(
    'INSERT INTO quotas VALUES(?,?,1) ON CONFLICT(principal,window) DO UPDATE SET used=used+1 WHERE used<? RETURNING used',
    principal,
    window,
    limit,
  );
  // Only a bounded principal lookup may accompany the counter. Never run a
  // business operation or consume its result before the quota check succeeds.
  const [counter, session] = sessionLookup ? await db.batch([quota, sessionLookup]) : [await quota.all()];
  ensure(counter.results.length, '请求过于频繁，请稍后再试', 429);
  return session?.results[0];
}
export async function operations(db, u, op, input) {
  ensure(u.role === 'admin');
  if (op === 'audit') {
    const { project, before, limit } = z
      .strictObject({ project: key, before: pos.optional(), limit: pos.max(100).default(50) })
      .parse(input);
    const rows = await db
      .sql(
        'SELECT * FROM audit WHERE scope=? AND seq<? ORDER BY seq DESC LIMIT ?',
        project,
        before ?? Number.MAX_SAFE_INTEGER,
        limit + 1,
      )
      .all();
    return {
      events: rows.results.slice(0, limit),
      next: rows.results.length > limit ? rows.results[limit - 1].seq : null,
    };
  }
  const { id, rev } = z.strictObject({ id: key, rev: pos }).parse(input);
  const i = await db.get('identity', id);
  ensure(i.rev === rev && !i.revoked && i.digest && !i.subject, '该身份不可轮换或已变化', 409);
  const token = secret();
  i.digest = await digest(token);
  await db.save(i);
  return { id, rev: i.rev, token };
}
