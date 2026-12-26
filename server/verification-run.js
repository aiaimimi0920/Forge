import { weightedAverage } from './score.js';

const parallelism = 3;
export const testingWrong = (v) => !!v.wrong && Object.keys(v.parts).length >= v.tiers.length;
export const runningPoints = (v, now) => Object.values(v.leases).filter((l) => l.until > now).length;

// Never speculate across the reference/probe boundary. A negative control
// stops on its first wrong answer, so only one official point may run at once.
export function nextVerificationIndex(v, now) {
  const probe = testingWrong(v);
  if (runningPoints(v, now) >= (probe ? 1 : parallelism)) return;
  const end = v.stop?.index ?? (probe ? v.total : v.tiers.length);
  for (let i = probe ? v.tiers.length : 0; i < end; i++)
    if (!v.parts[i] && !(v.leases[i]?.until > now)) return i;
}

export function verificationCase(p, index) {
  return p.cases[index] ?? p.cases.filter((c) => c.tier === 'official')[index - p.cases.length];
}

function settleFailure(v) {
  // An earlier point may still fail or need reassignment. Only finalize once
  // the entire prefix is known, regardless of result arrival order.
  for (let i = 0; i < v.stop.index; i++) if (!v.parts[i]) return;
  v.state = 'failed';
  v.failure = v.stop.reason;
  v.failedIndex = v.stop.index;
  v.leases = {};
  delete v.stop;
}

export function failVerification(v, index, reason) {
  v.stop = { index, reason };
  for (const i of Object.keys(v.leases)) if (Number(i) >= index) delete v.leases[i];
  settleFailure(v);
}

// Never retain checker messages, stdout or diagnostics. A build failure or
// infrastructure fault is NOT a counterexample.
export function recordVerification(v, index, result) {
  const { status, ms, score, cpu, memory, p95, p99, metrics } = result;
  const negative = index >= v.tiers.length;
  v.durationMs += ms;
  if (negative && status === 'wrong') {
    v.parts[index] = { status };
    v.state = 'done';
  } else if (status !== 'ok') failVerification(v, index, status);
  else if (negative) {
    v.parts[index] = { status };
    if (index + 1 === v.total) failVerification(v, index, 'accepted');
  } else {
    const base = { ms, score, cpu, memory, p95, p99 };
    if (Object.keys(v.objectives).some((name) => !Number.isFinite(base[name] ?? metrics[name])))
      return failVerification(v, index, 'metrics');
    v.parts[index] = { status, score };
    if (v.stop) return settleFailure(v);
    if (Object.keys(v.parts).length !== v.tiers.length) return;
    const official = v.tiers.flatMap((tier, i) => (tier === 'official' ? [i] : []));
    v.score = weightedAverage(
      official,
      (i) => v.parts[i].score,
      (i) => v.weights[i],
    );
    if (!v.wrong) v.state = 'done';
  }
}
