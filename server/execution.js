import { fleet } from './units.js';
// Count only accepted reports, never a lease that expired or was superseded.
// Environments are unitId declarations, not verified hardware fingerprints.
export function executionSummary(job) {
  const parts = Object.values(job.parts);
  if (!parts.length || parts.some((p) => !p.unitId)) return undefined;
  const nodes = new Set(parts.map((p) => p.unitId)).size;
  const environments = new Set(parts.map((p) => p.environment).filter(Boolean)).size;
  return { nodes, mixedEnvironments: environments > 1 };
}

// Recorded in the same optimistic write as the new lease. Do not copy a
// previous token, checkpoint, case, or environment into the history.
export function recordHandoff(job, previous, unitId) {
  (job.handoffs ??= []).push({
    from: previous.unitId,
    to: unitId,
    reason: previous.token ? 'expired' : 'infra',
  });
}

// Count only a known unitId verdict. Never retain arbitrary diagnostic text
// from discarded attempts or infer a startup fault from an expired lease.
export function recordStartupTimeout(job, unitId, report) {
  if (
    job.kind !== 'job' ||
    report.status !== 'infra' ||
    report.diagnostic !== 'sandbox startup deadline exceeded'
  )
    return;
  const counts = (job.startupTimeouts ??= {});
  counts[unitId] = (counts[unitId] ?? 0) + 1;
  return true;
}

// Administrator-only projection. Resolve only current names for the recorded
// identities in a single lookup; a missing identity must not lose the counts.
export async function dispatchReport(db, job, now) {
  const nodes = new Map(),
    routes = new Map();
  function node(id) {
    if (!nodes.has(id))
      nodes.set(id, { id, completed: 0, passed: 0, active: 0, overdue: 0, infraPending: 0 });
    return nodes.get(id);
  }
  for (const [id, count] of Object.entries(job.startupTimeouts ?? {})) node(id).startupTimeouts = count;
  for (const part of Object.values(job.parts)) {
    if (!part.unitId) continue;
    const row = node(part.unitId);
    row.completed++;
    if (part.status === 'ok') row.passed++;
  }
  if (job.state === 'running') {
    for (const lease of Object.values(job.leases)) {
      const row = node(lease.unitId);
      if (!lease.token) row.infraPending++;
      else if (lease.until <= now) row.overdue++;
      else row.active++;
    }
  }
  for (const { from, to, reason } of job.handoffs ?? []) {
    node(from);
    node(to);
    const key = `${from}:${to}:${reason}`;
    if (!routes.has(key)) routes.set(key, { from, to, reason, count: 0 });
    routes.get(key).count++;
  }
  if (!nodes.size) return undefined;
  for (const { id, name } of await fleet(db, job.scope, now)) if (nodes.has(id)) nodes.get(id).name = name;
  return { nodes: [...nodes.values()], handoffs: [...routes.values()] };
}
