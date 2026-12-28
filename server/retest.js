import { ensure, Fault } from './db.js';
import { eligibleNodes, identical, newExperiment, researchNodes } from './experiments.js';
import { timingPair } from './timing.js';
import { watchWindow } from './research-watch.js';

export async function configureRetest(db, task, version, base) {
  ensure(
    task.seeds.length === 1 &&
      Object.keys(task.weights).length === 1 &&
      task.weights.ms &&
      (!base || base.scores.score === 1),
    '自动复测需要单种子、仅优化 ms，已有起点须正式满分通过',
    422,
  );
  const { nodes } = await researchNodes(db, version, task.language);
  const node = nodes.find((n) => n.id === task.retest.node);
  ensure(node, '复测节点不可用，请重新选择', 409);
  task.screen = {
    leader: task.base,
    used: 0,
    stale: 0,
    environment: node.inventory.environment,
    nodeName: node.name,
  };
}

async function pendingRun(db, task) {
  const run = await db.get('experiment', task.screen.pending);
  ensure(
    run.scope === task.scope &&
      run.task === task.id &&
      run.base === task.screen.leader &&
      run.candidate === task.jobs.at(-1),
    '复测记录与研发任务不匹配',
    409,
  );
  return run;
}

export async function interruptRetest(db, task) {
  const screen = task.screen;
  if (!screen) return [];
  delete screen.waitingNode;
  if (!screen.pending) return [];
  const run = await pendingRun(db, task);
  screen.interrupted = run.id;
  delete screen.pending;
  if (!['queued', 'running'].includes(run.state)) return [];
  run.state = 'cancelled';
  run.leases = {};
  return [run];
}

// Never use a one-off time from a different machine or image to eliminate a candidate.
function comparable(job, task) {
  return (
    Object.keys(job.parts).length === job.total &&
    Object.values(job.parts).every(
      (p) =>
        !p.retries && p.ms > 0 && p.runner === task.retest.node && p.environment === task.screen.environment,
    )
  );
}

// A null review means this round is still open. Reserve its budget and experiment
// together, without advancing the search or taking another generation ticket.
export async function screenTrial(db, task, jobs, arena) {
  const s = task.screen,
    candidate = jobs.at(-1),
    base = s.leader;
  function review(outcome, evidence = {}) {
    delete s.waitingNode;
    if (outcome === 'baseline' || outcome === 'faster') {
      s.leader = candidate.id;
      s.stale = 0;
    } else s.stale++;
    return { base, outcome, ...evidence, leader: s.leader, stale: s.stale };
  }
  if (s.pending) {
    const run = await pendingRun(db, task);
    if (['queued', 'running'].includes(run.state)) return null;
    delete s.pending;
    if (run.state !== 'done')
      return review('stopped', { experiment: run.id, failure: run.failure ?? run.state });
    const { reason, reduction, wins, peak, recommendFinal } = run.summary;
    const outcome = reason === 'faster' && peak[1] > peak[0] ? 'memory' : reason;
    if (outcome === 'faster') s.recommendFinal = recommendFinal;
    return review(outcome, { experiment: run.id, reduction, wins, peak });
  }
  if (candidate.state !== 'done' || candidate.scores.score !== 1) return review('failed');
  if (!base) return review('baseline');
  const a = await db.get('job', base);
  if (
    jobs.slice(0, -1).some((j) => j.state === 'done' && j.source === candidate.source) ||
    (await identical(db, [a.source, candidate.source]))
  )
    return review('identical');
  const b = await db.get('job', candidate.id);
  const { problem, cases } = await timingPair(db, a, b);
  // A relay promises a head-to-head trial for each distinct passing solution.
  if (!task.relay && comparable(a, task) && comparable(b, task) && b.scores.ms >= a.scores.ms)
    return review(b.scores.ms === a.scores.ms ? 'tie' : 'slower');
  const nodes = await eligibleNodes(db, a, problem, cases);
  const node = nodes.find((n) => n.id === task.retest.node && n.inventory.environment === s.environment);
  if (!node) {
    if (!s.waitingNode) {
      s.waitingNode = true;
      await db.save(task);
    }
    return null;
  }
  const run = newExperiment(db, task.id, a, b, problem, cases, node, false);
  run.task = task.id;
  run.watch = watchWindow(problem.timeMs);
  run.deadline = Math.min(task.deadline, arena.end || Infinity);
  delete s.waitingNode;
  s.pending = run.id;
  s.used++;
  try {
    await db.saveExperiment(run, node, task);
  } catch (e) {
    // A rejected admission/revision guard rolled back both writes. The next tick re-reads them.
    if (!(e instanceof Fault && e.status === 409)) throw e;
  }
  return null;
}
