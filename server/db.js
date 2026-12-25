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
export function store(env) {
  let actor, operation;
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
  // A failed revision guard rolls back the entire D1 batch.
  async function save(...rows) {
    const batch = [];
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
      else
        batch.push(
          sql('UPDATE records SET data=?,rev=rev+1 WHERE id=? AND rev=?', data, row.id, row.rev),
          sql('INSERT INTO guard VALUES(changes())'),
          sql('DELETE FROM guard'),
        );
    }
    if (actor && !['heartbeat', 'claim'].includes(operation)) {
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
      "SELECT r.id,r.kind,r.scope,r.rev,r.created,json_remove(r.data,'$.parts','$.leases','$.attempts','$.checks') AS data FROM json_each(?) ids JOIN records r ON r.id=ids.value WHERE r.scope=? AND r.kind='job' ORDER BY ids.key",
      JSON.stringify(ids),
      scope,
    );
    return (await query.all()).results.map(decode);
  }
  return { get, list, create, save, put, read, sql, batch, decode, trials, audit };
}
