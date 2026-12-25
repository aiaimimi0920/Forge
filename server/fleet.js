import { z } from 'zod';
import { ensure } from './db.js';
import { key } from './schema.js';

// Shares extend only runner scheduling, never project membership or API access.
export function scopes(node) {
  return node.role === 'runner' && node.trusted && node.location === 'local' && !node.revoked
    ? [node.scope, ...(node.sharedProjects || [])]
    : [node.scope];
}

export async function fleet(db, project, now = Date.now()) {
  const rows = await db
    .sql(
      `WITH busy AS (
      SELECT json_extract(l.value,'$.runner') AS node, max(json_extract(l.value,'$.until')) AS deadline
      FROM records j, json_each(j.data,'$.leases') l
      WHERE j.kind='job' AND json_extract(j.data,'$.state')='running' AND json_extract(l.value,'$.until')>?
      GROUP BY node
    ) SELECT n.id,n.scope,n.rev,n.created,n.kind,
      json_remove(n.data,'$.digest','$.subject') AS data,b.deadline
    FROM records n LEFT JOIN busy b ON n.id=b.node
    WHERE n.kind='identity' AND json_extract(n.data,'$.role')='runner'
      AND (n.scope=? OR EXISTS(SELECT 1 FROM json_each(n.data,'$.sharedProjects') WHERE value=?))
    ORDER BY n.created`,
      now,
      project,
      project,
    )
    .all();
  return rows.results.flatMap((row) => {
    const n = db.decode(row);
    if (n.revoked || !scopes(n).includes(project)) return [];
    const busy = !!row.deadline;
    const status = busy
      ? 'busy'
      : n.paused
        ? 'paused'
        : !n.trusted
          ? 'untrusted'
          : n.seen > now - 30000
            ? 'idle'
            : 'offline';
    return [{ ...n, busy, status }];
  });
}

export async function dispatch(db, user, input) {
  ensure(user.role === 'admin');
  const { id, project, revision, paused, sharedProjects } = z
    .strictObject({
      id: key,
      project: key,
      revision: z.int().nonnegative(),
      paused: z.boolean(),
      sharedProjects: z.array(key).max(8),
    })
    .parse(input);
  const n = await db.get('identity', id);
  ensure(n.scope === project && n.role === 'runner' && n.trusted && !n.revoked && n.location === 'local');
  ensure((n.dispatchRev || 0) === revision, '调度配置已更新，请刷新', 409);
  ensure(new Set([project, ...sharedProjects]).size === sharedProjects.length + 1, '重复的共享项目', 422);
  if (sharedProjects.length) {
    const projects = await Promise.all([project, ...sharedProjects].map((p) => db.get('project', p)));
    ensure(
      projects.every((p) => p.public === false),
      '仅允许在私有项目间共享',
      422,
    );
  }
  // A concurrent claim also advances the identity revision in the same batch as the lease.
  if (n.sharedProjects?.some((p) => !sharedProjects.includes(p))) {
    const nodes = await fleet(db, project);
    ensure(!nodes.find((node) => node.id === id)?.busy, '请先暂停节点并等待当前任务结束', 409);
  }
  Object.assign(n, { paused, sharedProjects, dispatchRev: revision + 1 });
  await db.save(n);
  return { id, revision: n.dispatchRev, paused, sharedProjects };
}
