// The judge ranks verified timelines on evidence only, using weights it learns from which
// futures you actually keep (a pairwise logistic update). The model never decides the ranking.
import { FEATURES, type Feature, type Ranking, type Timeline } from "../../shared/types.js";

const LOWER_IS_BETTER = /(ms|time|latency|duration|size|bytes|err|loss|cost)/i;

export function features(timelines: Timeline[]): Record<string, Record<Feature, number>> {
  const out: Record<string, Record<Feature, number>> = {};
  const metricNames = new Set(timelines.flatMap((t) => Object.keys(t.verification?.metrics ?? {})));
  const metricScore = (t: Timeline): number => {
    if (metricNames.size === 0) return 0.5;
    let total = 0;
    for (const name of metricNames) {
      const vals = timelines.map((x) => x.verification?.metrics[name]).filter((v): v is number => typeof v === "number");
      const v = t.verification?.metrics[name];
      if (typeof v !== "number" || vals.length === 0) continue;
      const lo = Math.min(...vals);
      const hi = Math.max(...vals);
      const norm = hi === lo ? 1 : (v - lo) / (hi - lo);
      total += LOWER_IS_BETTER.test(name) ? 1 - norm : norm;
    }
    return total / metricNames.size;
  };
  const durations = timelines.map((t) => t.steps.reduce((n, s) => n + s.durationMs, 0));
  const maxDur = Math.max(1, ...durations);
  timelines.forEach((t, i) => {
    const v = t.verification;
    const checks = v && v.checks.length ? v.checks.filter((c) => c.passed).length / v.checks.length : v?.passed ? 1 : 0;
    const lines = v ? v.diff.linesAdded + v.diff.linesRemoved : 0;
    out[t.id] = {
      checks: round(checks),
      metric: round(metricScore(t)),
      smallDiff: round(lines === 0 ? 0.2 : 1 / (1 + lines / 40)),
      speed: round(1 - durations[i] / maxDur / 1.25),
      safety: round(1 - (v?.risk.score ?? 0)),
    };
  });
  return out;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export function score(f: Record<Feature, number>, w: Record<string, number>): number {
  return round(FEATURES.reduce((s, k) => s + (w[k] ?? 0) * f[k], 0));
}

export function rank(timelines: Timeline[], weights: Record<string, number>): Omit<Ranking, "rationale" | "at"> {
  const f = features(timelines);
  const scores: Record<string, number> = {};
  for (const t of timelines) scores[t.id] = score(f[t.id], weights);
  // A timeline that changed nothing cannot have fulfilled a wish.
  const eligible = timelines
    .filter((t) => t.status !== "failed" && t.verification?.passed && t.verification.diff.added.length + t.verification.diff.modified.length + t.verification.diff.deleted.length > 0)
    .map((t) => t.id);
  const order = [...timelines]
    .map((t) => t.id)
    .sort((a, b) => Number(eligible.includes(b)) - Number(eligible.includes(a)) || scores[b] - scores[a]);
  return { order, scores, features: f, weights: { ...weights }, eligible };
}

/** You kept `chosen`; every timeline the judge ranked above it teaches the weights. */
export function learn(ranking: Ranking, chosen: string, lr = 0.6): { weights: Record<string, number>; lesson: string } {
  const w = { ...ranking.weights };
  const fc = ranking.features[chosen];
  const above = ranking.order.slice(0, ranking.order.indexOf(chosen));
  const before = { ...w };
  for (const other of above) {
    const fo = ranking.features[other];
    const margin = FEATURES.reduce((s, k) => s + w[k] * (fc[k] - fo[k]), 0);
    const g = 1 - 1 / (1 + Math.exp(-margin));
    for (const k of FEATURES) w[k] = round(Math.max(0, w[k] + lr * g * (fc[k] - fo[k])));
  }
  if (above.length === 0) return { weights: w, lesson: "You kept the judge's top pick; preferences confirmed." };
  const deltas = FEATURES.map((k) => [k, w[k] - before[k]] as const).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const [k, d] = deltas[0];
  const label: Record<Feature, string> = { checks: "passing checks", metric: "better metrics", smallDiff: "small diffs", speed: "fast runs", safety: "safe commands" };
  return { weights: w, lesson: `You kept a future ranked #${above.length + 1}. Wishbone now weighs ${label[k]} ${d >= 0 ? "more" : "less"} (${d >= 0 ? "+" : ""}${d.toFixed(2)}).` };
}
