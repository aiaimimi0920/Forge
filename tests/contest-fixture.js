import { arenaApi, enqueue } from '../server/arena.js';
import { simulate, unit } from './orch-fixture.js';
import { setup } from './database.js';

const admin = { role: 'admin', id: 'admin' };
const payload = { language: 'python', files: { 'main.py': 'print(int(input())**2)' } };
const report = { status: 'ok', score: 1, ms: 2, memory: 0, cpu: 1, p95: 2, p99: 2 };
async function fixture(t, limit = 10, points = 3) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { db, env } = setup(t);
  const blobs = new Map();
  env.STORE = { put: (k, v) => blobs.set(k, v), get: (k) => ({ text: () => blobs.get(k) }) };
  const api = (op, data) => arenaApi(db, admin, op, data);
  const { id: project } = await api('project', { name: 'Race', language: 'python' });
  const grant = (role, i) => api('access', { project, role, name: `${role}-${i}` });
  const users = await Promise.all(Array.from({ length: 12 }, (_, i) => grant('member', i)));
  const nodes = await Promise.all([0, 1, 2].map((i) => unit(db, project, `unitId-${i}`)));
  const d = await api('draft', {
    project,
    problem: {
      title: 'Square',
      code: 'Square',
      type: 'standard',
      statement: 'Square an integer.',
      languages: ['python', 'cpp'],
      cases: [1, 2, 3]
        .slice(0, points)
        .map((n) => ({ tier: 'official', input: String(n), expected: String(n * n) })),
    },
  });
  const v = await api('publish', { id: d.id, rev: d.rev });
  const { id: arena } = await api('arena', { version: v.id, title: 'Race', limit });
  const submit = (i, task) => enqueue(db, users[i], { ...payload, arena }, task);
  const call = async (i, op, data, startup, pressure, warm) =>
    simulate(db, await db.get('fixtureUnit', nodes[i].id), op, data, true, false, startup, pressure, warm);
  const claim = (i, startup, pressure, warm) =>
    call(i, 'claim', { environment: 'fixture', profiles: ['standard'] }, startup, pressure, warm);
  const finish = (i, { job, index, token }) => call(i, 'result', { job, index, token, report });
  return { db, env, api, users, project, arena, submit, call, claim, finish, tick: (ms = 1) => (now += ms) };
}

const ticket = ({ job, index, token }) => ({ job, index, token });

async function warmWave(t, count = 2) {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < count; i++) {
    const files = { 'main.cpp': `int main(){return ${i};}` };
    ids.push((await enqueue(f.db, f.users[i], { arena: f.arena, language: 'cpp', files })).id);
    f.tick();
  }
  const first = [];
  for (let i = 0; i < count; i++) {
    first.push(await f.claim(i));
    f.tick();
  }
  for (const [i, task] of first.entries()) await f.finish(i, task);
  const warm = (i, header = ids[i]) => f.claim(i, undefined, undefined, header);
  return { ...f, ids, warm };
}

export { admin, payload, report, fixture, ticket, warmWave };
