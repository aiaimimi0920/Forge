import { z } from 'zod';
import { ensure } from './db.js';
import { key } from './schema.js';

const ttl = 60000;
export const session = z.strictObject({
  id: key,
  run: key,
  action: z.enum(['start', 'beat', 'release', 'failed']),
});

export async function currentDirector(db, t) {
  const row = await db
    .sql("SELECT * FROM records WHERE kind='director' AND scope=? AND id=?", t.scope, 'director:' + t.id)
    .first();
  return row && db.decode(row);
}

export function directorView(row, now = Date.now()) {
  if (!row) return undefined;
  const status = row.ended ?? (row.seen + ttl > now ? 'online' : 'stale');
  return { status, seen: row.seen };
}

function owns(row, u, run) {
  return row && row.by === u.id && row.run === run;
}

// Legacy single-step clients are allowed only outside a live session.
export async function checkDriver(db, t, u, run) {
  const row = await currentDirector(db, t);
  const online = directorView(row)?.status === 'online';
  ensure(run ? online && owns(row, u, run) : !online, 'director 会话已失效或任务正由其他进程推进', 409);
}

export async function directorSession(db, t, u, { run, action }) {
  const row = await currentDirector(db, t);
  const now = Date.now();
  if (action === 'start') {
    ensure(t.state === 'active', '任务未运行', 409);
    ensure(directorView(row, now)?.status !== 'online', '已有在线 director，请勿重复启动', 409);
    ensure(row?.run !== run, '请使用新的 director 会话', 409);
    const lease = row ?? db.create('director', t.scope, {}, 'director:' + t.id);
    Object.assign(lease, { run, by: u.id, seen: now, task: t.id });
    delete lease.ended;
    await db.startDirector(t, lease);
  } else {
    if (owns(row, u, run) && row.ended && action !== 'beat') return { ok: true };
    ensure(owns(row, u, run) && !row.ended, 'director 会话已更换或结束', 409);
    if (action === 'beat') {
      ensure(t.state === 'active' && row.seen + ttl > now, 'director 心跳已过期或任务已停止', 409);
      // Keep heartbeats out of task revisions, proposal writes and the audit stream.
      const updated = await db
        .sql(
          `UPDATE records SET data=json_set(data,'$.seen',?),rev=rev+1
        WHERE kind='director' AND id=? AND rev=? RETURNING id`,
          now,
          row.id,
          row.rev,
        )
        .first();
      ensure(updated, 'director 会话已变化', 409);
    } else {
      row.ended = action === 'failed' ? 'failed' : 'stopped';
      await db.save(row);
    }
  }
  return { ok: true };
}
