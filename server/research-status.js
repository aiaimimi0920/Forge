import { currentDirector, directorView } from './director.js';
import { dispatchReport } from './execution.js';
import { jobProgress } from './progress.js';
import { pinnedNode } from './preflight.js';
import { ensure } from './db.js';
import { taskAlerts } from './research-watch.js';

const open = (row) => ['queued', 'running'].includes(row?.state);

// One read-only snapshot for the administrator, never a tick or a lease renewal.
export async function researchStatus(db, t) {
  ensure(t.arena && Array.isArray(t.jobs) && Array.isArray(t.history), '研发任务记录不完整', 409);
  const [lease, arena, job, pair] = await Promise.all([
    currentDirector(db, t),
    db.get('arena', t.arena),
    t.jobs.length ? db.get('job', t.jobs.at(-1)) : null,
    t.screen?.pending ? db.get('experiment', t.screen.pending) : null,
  ]);
  ensure(
    arena.scope === t.scope &&
      (!job || (job.scope === t.scope && job.arena === t.arena)) &&
      (!pair || (pair.scope === t.scope && pair.task === t.id && pair.candidate === job?.id)),
    '研发记录不匹配',
    409,
  );
  const now = Date.now();
  const deadline = Math.min(t.deadline, arena.end || Infinity);
  const director = directorView(lease, now);
  const work = pair ?? job;
  const alerts = taskAlerts(t, arena, director, work, now);
  async function phase() {
    if (alerts.includes('unconfirmed')) return 'unknown';
    if (t.state !== 'active') return t.state;
    if (deadline <= now || arena.frozen) return 'closing';
    if (arena.start > now) return 'scheduled';
    if (t.ticket) return 'inflight';
    if (pair) return open(pair) ? 'retest' : 'settle';
    if (open(job)) return 'judging';
    if (t.screen?.waitingNode && (await pinnedNode(db, t, arena)) === 'unavailable') return 'node';
    if (job && t.jobs.length === (t.history.length + 1) * (t.strategy === 'agent' ? 1 : t.seeds.length))
      return 'settle';
    if (t.strategy === 'agent' && (await pinnedNode(db, t, arena)) === 'unavailable') return 'node';
    return 'next';
  }
  const report = {
    id: t.id,
    strategy: t.strategy,
    alerts,
    state: t.state,
    phase: await phase(),
    director,
    deadline,
    reason: t.reason,
    submitted: t.jobs.length,
    settled: t.history.length,
    reservedUntil: t.ticket?.until,
    pinned: t.screen?.nodeName,
  };
  if (open(work)) {
    const since = work.state === 'queued' ? work.created : work.watch?.since;
    if (since != null) report.idleSeconds = Math.max(0, Math.floor((now - since) / 1000));
  }
  if (job)
    report.latest = {
      id: job.id,
      state: job.state,
      completed: Object.keys(job.parts).length,
      total: job.total,
      progress: await jobProgress(db, job, now),
      dispatch: await dispatchReport(db, job, now),
    };
  if (pair)
    report.pair = {
      id: pair.id,
      state: pair.state,
      completed: Object.keys(pair.parts).length,
      total: pair.total,
      progress: await jobProgress(db, pair, now),
    };
  return report;
}
