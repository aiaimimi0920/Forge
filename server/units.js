// Read-only projection. Only Orch can publish capacity, never a project identity.
export async function fleet(db, project, now = Date.now()) {
  const [view] = await db.list('orch', project);
  if (!view || view.seen <= now - 30000) return [];
  const active = await db
    .sql(
      `SELECT id,json_extract(data,'$.leases') AS leases,json_extract(data,'$.requirements.policy') AS policy,
      json_extract(data,'$.requirements.type') AS type FROM records
    WHERE scope=? AND kind IN ('job','verification','experiment') AND json_extract(data,'$.state')='running'`,
      project,
    )
    .all();
  const live = new Map();
  for (const row of active.results)
    for (const [index, l] of Object.entries(JSON.parse(row.leases || '{}'))) {
      if (l.until > now)
        live.set(l.unitId, {
          count: (live.get(l.unitId)?.count ?? 0) + 1,
          exclusive: live.get(l.unitId)?.exclusive || row.policy === 'benchmark' || row.type === 'benchmark',
          job: row.id,
          index: Number(index),
          duration: l.leaseSeconds,
          remainingSeconds: Math.ceil((l.until - now) / 1000),
        });
    }
  return view.nodes.map((n) => {
    if (n.heartbeat <= now - 60000 && n.status !== 'paused') n = { ...n, status: 'offline' };
    const lease = live.get(n.id),
      status =
        lease && (lease.exclusive || lease.count >= (n.slots ?? 1)) && n.status === 'idle'
          ? 'busy'
          : n.status;
    return {
      ...n,
      scope: project,
      seen: n.heartbeat,
      rev: view.rev,
      trusted: true,
      controllerOnline: view.leaderUntil > now,
      busy: status === 'busy',
      paused: status === 'paused',
      status,
      lease,
      environment: n.inventory.environment,
      profiles: n.inventory.profiles,
      calibrated: !!n.calibrations,
    };
  });
}
// Keep history aggregation off the hot claim/dispatch path and scoped to the selected project.
export async function monitoredFleet(db, project) {
  const now = Date.now();
  const [nodes, stats] = await Promise.all([
    fleet(db, project, now),
    db
      .sql(
        `WITH recent AS (
      SELECT data FROM records WHERE kind='job' AND scope=? ORDER BY created DESC,id DESC LIMIT 20
    ) SELECT json_extract(p.value,'$.unitId') AS node, count(*) AS completed,
      sum(json_extract(p.value,'$.status')='ok') AS passed,
      avg(json_extract(p.value,'$.turnaroundMs')) AS averageMs,
      sum(CASE WHEN json_extract(p.value,'$.turnaroundMs') IS NOT NULL
        THEN coalesce(json_extract(p.value,'$.retries'),0) END) AS retries
    FROM recent r, json_each(r.data,'$.parts') p GROUP BY node`,
        project,
      )
      .all(),
  ]);
  const history = new Map(stats.results.map(({ node, ...values }) => [node, values]));
  return nodes.map((n) => {
    const recent = history.get(n.id) ?? { completed: 0, passed: 0, averageMs: null, retries: 0 };
    // Full-machine equivalent, not a bill or a credit against the VM guard.
    const estimateMicros =
      recent.averageMs != null && n.hourlyMicros != null
        ? Math.ceil((n.hourlyMicros * recent.averageMs) / 3600000)
        : undefined;
    return {
      ...n,
      pollSecondsAgo: n.seen ? Math.max(0, Math.floor((now - n.seen) / 1000)) : null,
      recent,
      estimateMicros,
    };
  });
}
