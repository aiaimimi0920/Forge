import { z } from 'zod';
import { ensure } from './db.js';
import { key } from './schema.js';
import { checkSource, checkVerification, solution } from './source.js';
import { testingWrong } from './verification-run.js';
import { compatible, matchingProfile } from './scheduler.js';
import { fleet } from './fleet.js';

const start = z.strictObject({
  id: key,
  rev: z.int().positive(),
  reference: solution,
  wrong: solution.optional(),
});
const lookup = z.strictObject({ id: key });
const active = (v) => ['queued', 'running'].includes(v.state);

// Draft and verification are revision-guarded together at launch. The snapshot
// never moves under a lease, and a second launch cannot orphan the first one.
export async function checkIdle(db, draft) {
  if (draft.verification)
    ensure(!active(await db.get('verification', draft.verification)), '请先等待验题完成或取消验题', 409);
}

// Keep the author informed without disclosing machine IDs, tokens or case order.
function activity(v, now) {
  let inFlight = 0,
    overdue = 0,
    renewalSeconds;
  for (const l of Object.values(v.leases)) {
    if (l.until <= now) {
      if (l.token) overdue++; // An infra retry marker is not a lost reply.
      continue;
    }
    inFlight++;
    const seconds = Math.ceil((l.until - now) / 1000);
    if (seconds <= (l.leaseSeconds === 45 ? 20 : 35))
      renewalSeconds = Math.min(renewalSeconds ?? seconds, seconds);
  }
  return { inFlight, ...(overdue && { overdue }), ...(renewalSeconds && { renewalSeconds }) };
}

export function verificationView(v) {
  const { id, state, language, counts, failure, score, created, durationMs } = v;
  const completed = Object.keys(v.parts).length;
  const negative = testingWrong(v);
  const index = failure ? v.failedIndex : completed;
  return {
    id,
    state,
    language,
    counts,
    created,
    score,
    durationMs,
    total: v.tiers.length,
    passed: Math.min(completed, v.tiers.length),
    probe: !!v.wrong,
    tested: Math.max(0, completed - v.tiers.length),
    ...(active(v)
      ? {
          ...activity(v, Date.now()),
          checkingPrefix: !!v.stop,
          currentLanguage: negative ? v.wrongLanguage : language,
        }
      : {}),
    retries: Object.values(v.attempts).reduce((sum, n) => sum + n - 1, 0),
    ...(failure
      ? {
          failure,
          point: negative ? index - v.tiers.length + 1 : index + 1,
          tier: negative ? 'official' : v.tiers[index],
        }
      : {}),
  };
}

export async function verifyApi(db, user, op, input) {
  ensure(['admin', 'author'].includes(user.role));
  const data = (op === 'verifydraft' ? start : lookup).parse(input);
  const current = op === 'verifydraft' ? null : await db.get('verification', data.id);
  const d = await db.get('draft', current ? current.draft : data.id);
  ensure(user.role === 'admin' || (d.scope === user.scope && d.owner === user.id));
  if (current) {
    ensure(d.verification === current.id && current.hash === d.hash, '验题已失效，请刷新草稿', 409);
    if (op === 'cancelverify') {
      ensure(active(current), '验题已结束', 409);
      current.state = 'cancelled';
      current.leases = {};
      await db.save(current);
    }
    const view = verificationView(current);
    // Consult the roster only on idle polls. A failed read must never turn
    // a successful launch or cancellation into an ambiguous write response.
    if (view.inFlight === 0) view.waiting = await waitReason(db, current);
    return view;
  }
  ensure(data.rev === d.rev && d.published !== d.hash, '草稿已变更或已发布', 409);
  await checkIdle(db, d);
  const p = await db.read(d.hash);
  // An administrator can replace an author's draft with another owner's shards.
  // Draft ownership alone must not grant permission to run code against them.
  if (p.shards && user.role !== 'admin') {
    const row = await db
      .sql(
        `SELECT count(*) AS n FROM json_each(?) s JOIN records r ON r.id=s.value
         WHERE r.kind='shard' AND r.scope=? AND json_extract(r.data,'$.owner')=?`,
        JSON.stringify(p.shards),
        d.scope,
        user.id,
      )
      .first();
    ensure(row.n === p.shards.length, '仅可使用本人上传的分片验题');
  }
  const counts = checkVerification(p);
  const { reference, wrong } = data;
  checkSource(p, reference);
  if (wrong) checkSource(p, wrong);
  const save = ({ language, files, params }) => db.put({ language, files, params });
  const v = db.create('verification', d.scope, {
    draft: d.id,
    hash: d.hash,
    owner: user.id,
    stage: 'verify',
    state: 'queued',
    language: reference.language,
    source: await save(reference),
    ...(wrong ? { wrong: await save(wrong), wrongLanguage: wrong.language } : {}),
    requirements: {
      policy: 'local',
      profile: p.profile,
      type: p.type,
      memoryMB: p.memoryMB,
      timeMs: p.timeMs,
      steps: 1,
    },
    counts,
    tiers: p.cases.map((c) => c.tier),
    weights: p.cases.map((c) => c.weight),
    objectives: p.objectives,
    total: p.cases.length + (wrong ? counts.official : 0),
    attempts: {},
    parts: {},
    leases: {},
    durationMs: 0,
  });
  d.verification = v.id;
  await db.save(v, d);
  return verificationView(v);
}

// Return a reason only, never identities, inventory or another project's work.
async function waitReason(db, v) {
  const local = (await fleet(db, v.scope)).filter((n) => n.location === 'local' && n.trusted);
  if (!local.length) return 'unavailable';
  const capable = local.filter((n) => compatible(v, { ...n, paused: false }));
  if (!capable.length) return 'mismatch';
  const enabled = capable.filter((n) => !n.paused);
  if (!enabled.length) return 'paused';
  const online = enabled.filter((n) => n.status !== 'offline');
  if (!online.length) return 'offline';
  const ready = online.filter((n) => n.inventory && matchingProfile(v.requirements, n.inventory));
  if (!ready.length) return 'environment';
  return ready.some((n) => !n.busy) ? 'ready' : 'busy';
}
