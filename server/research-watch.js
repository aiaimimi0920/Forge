import { directorView } from './director.js';
import { taskView } from './meter.js';

// Only research submissions and their automatic pairs have a progress clock.
// The first claim starts it. Renewals, infra and retries are not new results.
export function watchWindow(timeMs, repeat = 1) {
  return { windowMs: Math.max(120000, timeMs * repeat + 60000) };
}

export function taskAlerts(t, arena, director, work, now) {
  const closing = arena.frozen || Math.min(t.deadline, arena.end || Infinity) <= now;
  const alerts = [];
  if (t.reason === 'unknown' || (t.ticket && (closing || t.ticket.until <= now))) alerts.push('unconfirmed');
  if (t.state !== 'active') return alerts;
  if (['stale', 'failed'].includes(director?.status)) alerts.push(director.status);
  if (closing) {
    if (!t.ticket) alerts.push('closing');
  } else if (!t.ticket && arena.start <= now) {
    if (work?.state === 'queued' && now - work.created >= 60000) alerts.push('queue');
    if (work?.state === 'running' && work.watch && now - work.watch.since >= work.watch.windowMs)
      alerts.push('quiet');
  }
  return alerts;
}

// Use the same workspace snapshot, not one detail or fleet query per task.
export function monitoredTasks(tasks, sessions, arenas, jobs, pairs) {
  if (!tasks.length) return [];
  const now = Date.now();
  const owners = new Map(sessions.map((s) => [s.task, directorView(s, now)]));
  const contests = new Map(arenas.map((a) => [a.id, a]));
  const work = new Map([...jobs, ...pairs].map((j) => [j.id, j]));
  return tasks.map((t) => {
    const director = owners.get(t.id);
    const arena = contests.get(t.arena);
    // A partial historical record must not break or unredact the entire workspace.
    if (!arena || !Array.isArray(t.jobs) || !Array.isArray(t.history))
      return { ...taskView(t), director, alerts: ['incomplete'] };
    const latest = work.get(t.screen?.pending ?? t.jobs.at(-1));
    return { ...taskView(t), director, alerts: taskAlerts(t, arena, director, latest, now) };
  });
}
