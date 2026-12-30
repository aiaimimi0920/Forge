export class Fault extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function ensure(ok, message = '权限不足', status = 403) {
  if (!ok) throw new Fault(status, message);
}
export const id = () => crypto.randomUUID(),
  secret = () => id().replaceAll('-', '') + id().replaceAll('-', '');
export async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
export async function notifyController(view, request = fetch) {
  if (!view?.wake || view.leaderUntil <= Date.now()) return;
  const res = await request('https://orch.yamiyu.com/auth/application/notify', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: { Authorization: 'Bearer ' + view.wake },
  });
  if (!res.ok) throw Error('controller notification rejected');
}
export function store(env, ctx) {
  let actor, operation, binding;
  const fenceBinding = (project, rev, leader) => {
    binding = { project, rev, leader };
  };
  const audit = (u, op) => {
    actor = u.id;
    operation = op;
  };
  const sql = (q, ...args) => env.DB.prepare(q).bind(...args);
  const batch = (statements) => env.DB.batch(statements);
  const decode = (r) => ({
    ...JSON.parse(r.data),
    id: r.id,
    scope: r.scope,
    kind: r.kind,
    rev: r.rev,
    created: r.created,
  });
  const encode = ({ id, scope, kind, rev, created, ...data }) => JSON.stringify(data);
  async function get(kind, key) {
    const row = await sql('SELECT * FROM records WHERE id=? AND kind=?', key, kind).first();
    ensure(row, '记录不存在', 404);
    return decode(row);
  }
  async function list(kind, scope) {
    const q =
      scope === undefined
        ? sql('SELECT * FROM records WHERE kind=? ORDER BY created', kind)
        : sql('SELECT * FROM records WHERE scope=? AND kind=? ORDER BY created', scope, kind);
    return (await q.all()).results.map(decode);
  }
  const create = (kind, scope, values, key = id()) => ({
    ...values,
    kind,
    scope,
    id: key,
    rev: 0,
    created: Date.now(),
  });
  const save = (...rows) => commit(rows);
  function startDirector(task, lease) {
    // Reject acquisition racing a pause or proposal. Fence a prepared tick,
    // but never invalidate the revision a pending receipt needs to settle.
    const guard = sql(
      "UPDATE records SET rev=rev+? WHERE kind='task' AND id=? AND rev=?",
      task.ticket ? 0 : 1,
      task.id,
      task.rev,
    );
    return commit([lease], guard);
  }
  // Stop the owner present at commit time, even if a heartbeat or recovery
  // arrived after the control request read the task. No session is also valid.
  function stopDirector(task, ...pending) {
    const close = sql(
      `UPDATE records SET data=json_set(data,'$.ended','stopped'),rev=rev+1
      WHERE kind='director' AND scope=? AND id=? AND json_extract(data,'$.ended') IS NULL`,
      task.scope,
      'director:' + task.id,
    );
    return commit([task, ...pending], undefined, close);
  }
  // Updating a per-entrant counter must not overwrite other entrants' counts.
  // Keep the task revision, job insert, admission check and audit in one batch.
  function saveSubmission(job, task) {
    const path = `$.counts."${job.owner}"`;
    const next = 'json_set(data,?,coalesce(json_extract(data,?),0)+1)';
    const reserve = sql(
      `UPDATE records SET data=${next},rev=rev+1
       WHERE id=? AND kind='arena' AND scope=? AND json_extract(data,'$.version')=?
         AND NOT coalesce(json_extract(data,'$.frozen'),0)
         AND json_extract(data,'$.start')<=? AND (json_extract(data,'$.end') IS NULL OR json_extract(data,'$.end')>?)
         AND coalesce(json_extract(data,?),0)<json_extract(data,'$.limit')
         AND length(CAST(${next} AS BLOB))<1500000`,
      path,
      path,
      job.arena,
      job.scope,
      job.version,
      job.created,
      job.created,
      path,
      path,
      path,
    );
    return commit(task ? [job, task] : [job], reserve);
  }
  // Fence the Orch catalog revision and serialize experiments pinned to the same unit.
  function saveExperiment(run, node, task) {
    const guard = sql(
      `UPDATE records SET rev=rev WHERE kind='orch' AND scope=? AND rev=? AND NOT EXISTS (
         SELECT 1 FROM records WHERE kind='experiment' AND json_extract(data,'$.state') IN ('queued','running')
           AND (json_extract(data,'$.requirements.node')=? OR
             (json_extract(data,'$.base')=? AND json_extract(data,'$.candidate')=?))
       ) AND (? IS NULL OR EXISTS (
         SELECT 1 FROM records WHERE kind='arena' AND id=? AND scope=? AND NOT coalesce(json_extract(data,'$.frozen'),0)
           AND json_extract(data,'$.version')=? AND ? < ?
       ))`,
      run.scope,
      node.rev,
      node.id,
      run.base,
      run.candidate,
      task?.arena ?? null,
      task?.arena ?? null,
      run.scope,
      run.version,
      Date.now(),
      run.deadline ?? null,
    );
    return commit(task ? [run, task] : [run], guard);
  }
  // A failed revision or admission guard rolls back the entire D1 batch.
  async function commit(rows, reserve, after) {
    const batch = [];
    const guarded = (statement) =>
      batch.push(statement, sql('INSERT INTO guard VALUES(changes())'), sql('DELETE FROM guard'));
    if (binding)
      batch.push(
        sql(
          "INSERT INTO guard SELECT EXISTS(SELECT 1 FROM records WHERE kind='orch-binding' AND id=? AND rev=?)",
          'orch-binding:' + binding.project,
          binding.rev,
        ),
        sql('DELETE FROM guard'),
      );
    if (reserve) guarded(reserve);
    if (binding?.leader)
      guarded(
        sql(
          `UPDATE records SET rev=rev WHERE kind='orch' AND scope=?
        AND json_extract(data,'$.leader')=? AND json_extract(data,'$.leaderUntil')>?`,
          binding.project,
          binding.leader,
          Date.now(),
        ),
      );
    for (const row of rows) {
      const data = encode(row);
      ensure(new TextEncoder().encode(data).length < 1500000, '记录过大', 413);
      if (!row.rev)
        batch.push(
          sql(
            'INSERT INTO records(id,kind,scope,data,created) VALUES(?,?,?,?,?)',
            row.id,
            row.kind,
            row.scope,
            data,
            row.created,
          ),
        );
      else guarded(sql('UPDATE records SET data=?,rev=rev+1 WHERE id=? AND rev=?', data, row.id, row.rev));
    }
    if (after) batch.push(after);
    if (actor) {
      const row = rows[0];
      batch.push(
        sql(
          'INSERT INTO audit(at,actor,operation,target,scope) VALUES(?,?,?,?,?)',
          Date.now(),
          actor,
          operation,
          row.id,
          row.kind === 'project' ? row.id : row.scope,
        ),
      );
      if (['rotate', 'revoke'].includes(operation))
        batch.push(sql('DELETE FROM sessions WHERE identity=? OR identity LIKE ?', row.id, row.id + ':%'));
    }
    try {
      await env.DB.batch(batch);
    } catch (e) {
      if (/CHECK constraint failed|UNIQUE constraint failed/.test(e.message))
        throw new Fault(409, '状态已更新，请重新读取');
      throw e;
    }
    if (ctx?.waitUntil && !env.FORGE_PREVIEW && !binding) {
      const changes = rows.filter((r) => ['job', 'verification', 'experiment'].includes(r.kind));
      for (const scope of new Set(changes.map((r) => r.scope)))
        ctx.waitUntil(
          list('orch', scope)
            .then(([view]) => notifyController(view))
            .catch(() => console.warn('controller notification unavailable')),
        );
    }
    for (const row of rows) row.rev++;
    return rows[0];
  }
  async function put(obj) {
    const text = JSON.stringify(obj),
      hash = await digest(text);
    await env.STORE.put(hash, text, { onlyIf: { etagDoesNotMatch: '*' } });
    return hash;
  }
  async function read(hash) {
    const entry = await env.STORE.get(hash);
    ensure(entry, '快照缺失', 503);
    const text = await entry.text();
    ensure((await digest(text)) === hash, '快照校验失败', 503);
    return JSON.parse(text);
  }
  async function trials(scope, ids) {
    if (!ids.length) return [];
    const query = sql(
      "SELECT r.id,r.kind,r.scope,r.rev,r.created,json_remove(r.data,'$.parts','$.leases','$.attempts','$.checks','$.handoffs','$.execution','$.queueTurn','$.lastClaimedAt','$.queueMs','$.startupTimeouts') AS data FROM json_each(?) ids JOIN records r ON r.id=ids.value WHERE r.scope=? AND r.kind='job' ORDER BY ids.key",
      JSON.stringify(ids),
      scope,
    );
    return (await query.all()).results.map(decode);
  }
  return {
    get,
    list,
    create,
    save,
    saveSubmission,
    startDirector,
    stopDirector,
    saveExperiment,
    put,
    read,
    sql,
    batch,
    decode,
    trials,
    audit,
    fenceBinding,
  };
}
