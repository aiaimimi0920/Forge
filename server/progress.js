import { compatible, matchingProfile } from './evaluation.js';
import { fleet } from './units.js';

// Only a new claim counts as a retry. An expired lease or an infra marker
// can still end in cancellation or exhaustion without a new attempt.
export const retries = (job) => Object.values(job.attempts).reduce((sum, n) => sum + n - 1, 0);

export function activity(job, now) {
  let inFlight = 0,
    retrying = 0,
    overdue = 0,
    infraPending = 0,
    renewalSeconds;
  for (const [index, lease] of Object.entries(job.leases)) {
    if (!lease.token) {
      infraPending++;
      continue;
    }
    if (lease.until <= now) {
      overdue++;
      continue;
    }
    inFlight++;
    if (job.attempts[index] > 1) retrying++;
    const seconds = Math.ceil((lease.until - now) / 1000);
    if (seconds <= (lease.leaseSeconds === 45 ? 20 : 35))
      renewalSeconds = Math.min(renewalSeconds ?? seconds, seconds);
  }
  return {
    inFlight,
    ...(retrying && { retrying }),
    ...(overdue && { overdue }),
    ...(infraPending && { infraPending }),
    ...(renewalSeconds && { renewalSeconds }),
  };
}

// Use the same project sharing, hard constraints and inventory checks as claim.
// A preference is not a hard location requirement, and ready is not a reservation.
export async function waitReason(db, job, now = Date.now()) {
  const { policy } = job.requirements;
  const candidates = (await fleet(db, job.scope, now)).filter(
    (n) => n.trusted && (!['local', 'cloud'].includes(policy) || n.location === policy),
  );
  if (!candidates.length) return 'unavailable';
  const capable = candidates.filter((n) => compatible(job, { ...n, paused: false, status: 'idle' }));
  if (!capable.length) return 'mismatch';
  const enabled = capable.filter((n) => !n.paused);
  if (!enabled.length) return 'paused';
  const online = enabled.filter((n) => n.status !== 'offline');
  if (!online.length) return 'offline';
  const ready = online.filter((n) => n.inventory && matchingProfile(job.requirements, n.inventory));
  if (!ready.length) return 'environment';
  return ready.some((n) => !n.busy) ? 'ready' : 'busy';
}

export async function jobProgress(db, job, now = Date.now()) {
  const summary = { retries: retries(job) };
  if (!['queued', 'running'].includes(job.state)) return summary;
  const { renewalSeconds, ...live } = activity(job, now);
  if (renewalSeconds) live.renewalDue = true;
  if (!live.inFlight) live.waiting = await waitReason(db, job, now);
  return { ...summary, ...live };
}
