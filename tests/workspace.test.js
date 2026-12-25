import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaApi } from '../server/arena.js';
import { setup } from './database.js';

test('workspace snapshot keeps public, owner and administrator projections separate', async (t) => {
  const { db } = setup(t);
  const p = db.create('project', 'root', { public: true });
  const row = (kind, data) => db.create(kind, p.id, data);
  const member = row('identity', { role: 'member', subject: 'sensitive-subject' });
  const other = row('identity', { role: 'member', digest: 'sensitive-digest' });
  const open = row('version', { public: true, hash: 'sensitive-hash', requirements: {} });
  const closed = row('version', { public: false });
  const job = (owner, stage) =>
    row('job', {
      stage,
      owner,
      requirements: { feedback: 'none' },
      source: 'sensitive-source',
      parts: { 1: 'sensitive-result', 2: 'sensitive-result' },
      leases: ['sensitive-lease'],
    });
  const own = job(member.id, 'official');
  await db.save(
    p,
    member,
    other,
    open,
    closed,
    own,
    job(member.id, 'final'),
    job(other.id, 'official'),
    row('arena', { version: open.id, counts: { [member.id]: 2 } }),
    row('arena', { version: closed.id, counts: {} }),
    row('task', { ticket: 'sensitive-ticket' }),
    row('pool', { paused: true }),
    ...[member, other].flatMap(({ id: owner }) => [
      row('draft', { owner, hash: 'sensitive-draft' }),
      row('package', { owner, validation: { final: true, hidden: 'admin-only' } }),
    ]),
    db.create('version', crypto.randomUUID(), { public: true }),
  );
  async function view(user) {
    const result = await arenaApi(db, user, 'workspace', { project: p.id });
    assert(!JSON.stringify(result).includes('sensitive-'));
    return result;
  }
  for (const user of [{ role: 'guest' }, { ...member, scope: crypto.randomUUID() }]) {
    const result = await view(user);
    assert.deepEqual(
      result.versions.map((v) => v.id),
      [open.id],
    );
    assert(!('requirements' in result.versions[0]));
    assert.deepEqual(
      result.arenas.map((a) => a.version),
      [open.id],
    );
    for (const name of ['people', 'drafts', 'packages', 'tasks', 'jobs']) assert.deepEqual(result[name], []);
    assert.equal(result.cloud, undefined);
  }
  const personal = await view(member);
  assert.equal(personal.versions.length, 2);
  assert.equal(personal.arenas.find((a) => a.version === open.id).submissions, 2);
  assert.deepEqual(
    personal.jobs.map((j) => [j.id, j.completed]),
    [[own.id, 2]],
  );
  for (const name of ['drafts', 'packages'])
    assert.deepEqual(
      personal[name].map((r) => r.owner),
      [member.id],
    );
  assert.deepEqual(personal.packages[0].validation, { final: true });
  assert.equal(personal.people.length + personal.tasks.length, 0);
  assert.equal(personal.cloud, undefined);
  const admin = await view({ role: 'admin', id: 'admin' });
  assert.equal(admin.people.length, 2);
  assert.equal(admin.jobs.length, 3);
  assert.equal(admin.tasks.length, 1);
  assert.equal(admin.drafts.length, 2);
  assert.equal(admin.packages.length, 2);
  assert.equal(admin.packages[0].validation.hidden, 'admin-only');
  assert.equal(admin.cloud.paused, true);
});
