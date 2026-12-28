import { weightedAverage } from './score.js';

export const rounds = 4;

// Keep each case's pair adjacent. Reverse the order on alternate rounds.
export function experimentStep(run, index) {
  const count = run.weights.length;
  const round = Math.floor(index / (2 * count));
  return { point: Math.floor(index / 2) % count, side: (round + index) % 2, round };
}

function stats(values) {
  const [min, low, high, max] = [...values].sort((a, b) => a - b);
  return { min, median: (low + high) / 2, max };
}

function summary(run) {
  const samples = Array.from({ length: rounds }, () => [[], []]);
  const peak = [0, 0];
  for (let i = 0; i < run.total; i++) {
    const { point, side, round } = experimentStep(run, i);
    samples[round][side][point] = run.parts[i].ms;
    peak[side] = Math.max(peak[side], run.parts[i].memory);
  }
  const pairs = samples.map((pair) =>
    pair.map((points) =>
      weightedAverage(
        points,
        (ms) => ms,
        (_, i) => run.weights[i],
      ),
    ),
  );
  const base = stats(pairs.map(([a]) => a)),
    candidate = stats(pairs.map(([, b]) => b));
  const wins = pairs.filter(([a, b]) => b < a).length;
  const change = 100 * (1 - candidate.median / base.median);
  const valid = Object.values(run.parts).every((p) => p.ms > 0);
  const reduction = valid && Number.isFinite(change) && base.min > 0 && candidate.min > 0 ? change : null;
  const retries = Object.values(run.attempts).reduce((n, x) => n + x - 1, 0);
  const reason = run.identical
    ? 'identical'
    : retries
      ? 'retry'
      : reduction === null
        ? 'invalid'
        : wins !== rounds || candidate.max >= base.min
          ? 'overlap'
          : reduction < 5
            ? 'small'
            : 'faster';
  return {
    pairs,
    base,
    candidate,
    peak,
    wins,
    reduction,
    retries,
    reason,
    hasFinal: run.hasFinal,
    recommendFinal: reason === 'faster' && run.hasFinal && peak[1] <= peak[0],
  };
}

export function recordExperiment(run, index, { status, score, ms, memory }) {
  if (status !== 'ok' || score !== 1) {
    run.failure = status === 'ok' ? 'score' : status;
    run.state = 'failed';
    return;
  }
  run.parts[index] = { ms, memory };
  if (index + 1 === run.total) {
    run.state = 'done';
    run.summary = summary(run);
  }
}
