// Count only accepted reports, never a lease that expired or was superseded.
// Environments are runner declarations, not verified hardware fingerprints.
export function executionSummary(job) {
  const parts = Object.values(job.parts);
  if (!parts.length || parts.some((p) => !p.runner)) return undefined;
  const nodes = new Set(parts.map((p) => p.runner)).size;
  const environments = new Set(parts.map((p) => p.environment).filter(Boolean)).size;
  return { nodes, mixedEnvironments: environments > 1 };
}

// Recorded in the same optimistic write as the new lease. Do not copy a
// previous token, checkpoint, case, or environment into the history.
export function recordHandoff(job, previous, runner) {
  (job.handoffs ??= []).push({
    from: previous.runner,
    to: runner,
    reason: previous.token ? 'expired' : 'infra',
  });
}

// Count only a known runner verdict. Never retain arbitrary diagnostic text
// from discarded attempts or infer a startup fault from an expired lease.
export function recordStartupTimeout(job, runner, report) {
  if (
    job.kind !== 'job' ||
    report.status !== 'infra' ||
    report.diagnostic !== 'sandbox startup deadline exceeded'
  )
    return;
  const counts = (job.startupTimeouts ??= {});
  counts[runner] = (counts[runner] ?? 0) + 1;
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
    if (!part.runner) continue;
    const row = node(part.runner);
    row.completed++;
    if (part.status === 'ok') row.passed++;
  }
  if (job.state === 'running') {
    for (const lease of Object.values(job.leases)) {
      const row = node(lease.runner);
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
  const names = await db
    .sql(
      `SELECT id, json_extract(data,'$.name') AS name FROM records
     WHERE kind='identity' AND json_extract(data,'$.role')='runner' AND id IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...nodes.keys()]),
    )
    .all();
  for (const { id, name } of names.results) nodes.get(id).name = name;
  return { nodes: [...nodes.values()], handoffs: [...routes.values()] };
}
