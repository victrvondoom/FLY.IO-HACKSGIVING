// The Board (inherited from DIBS): agents declare what they are about to do, the board reports
// where two declarations collide, and holds the questions only the human can answer.
// It reports; it never acts. Claims are advisory.
import { randomUUID } from "node:crypto";
import type { Ledger } from "./ledger/ledger.js";
import type { Claim, Overlap, OverlapSignal, Projection } from "../../shared/types.js";

const STOP = new Set(
  "a an the and or to of in on for with by from into make use using it its this that be is are was then via so as at"
    .split(" "),
);

export function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s./_-]/g, " ")
      .split(/\s+/)
      .map((t) => t.replace(/(ing|ed|es|s)$/, ""))
      .filter((t) => t.length > 1 && !STOP.has(t)),
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

function pathsCollide(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");
  const x = norm(a);
  const y = norm(b);
  if (x === y || x === "*" || y === "*") return true;
  const strip = (p: string) => (p.endsWith("/*") ? p.slice(0, -2) : p);
  return y.startsWith(strip(x) + "/") || x.startsWith(strip(y) + "/");
}

export const OBJECTIVE_THRESHOLD = 0.5;

export interface DetectedOverlap {
  signal: OverlapSignal;
  other: Claim;
  refs: string[];
  similarity: number;
  detail: string;
}

/** Compare one claim with the other active claims of *different* agents. Pure. */
export function detectOverlaps(claim: Claim, others: Claim[]): DetectedOverlap[] {
  const found: DetectedOverlap[] = [];
  const mine = tokens(claim.objective);
  for (const other of others) {
    if (other.id === claim.id || other.agentId === claim.agentId || other.status !== "active") continue;
    const sim = jaccard(mine, tokens(other.objective));
    if (sim >= OBJECTIVE_THRESHOLD) {
      found.push({ signal: "same-objective", other, refs: [], similarity: round(sim), detail: `objectives ${Math.round(sim * 100)}% alike` });
    }
    const paths = claim.paths.filter((p) => other.paths.some((q) => pathsCollide(p, q)));
    if (paths.length) found.push({ signal: "same-path", other, refs: paths.map((p) => `path:${p}`), similarity: 1, detail: `both touch ${paths.join(", ")}` });
    const res = claim.resources.filter((r) => other.resources.includes(r));
    if (res.length) found.push({ signal: "same-resource", other, refs: res.map((r) => `resource:${r}`), similarity: 1, detail: `both use ${res.join(", ")}` });
    const refs = claim.refs.filter((r) => other.refs.includes(r));
    if (refs.length) found.push({ signal: "same-ref", other, refs, similarity: 1, detail: `both reference ${refs.join(", ")}` });
  }
  return found;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export class Board {
  constructor(private ledger: Ledger, private view: () => Projection) {}

  declare(agentId: string, input: { objective: string; paths?: string[]; resources?: string[]; refs?: string[]; wishId?: string }): { claim: Claim; overlaps: Overlap[] } {
    const id = `clm_${randomUUID().slice(0, 8)}`;
    this.ledger.append(
      "claim.declared",
      { id, agentId, wishId: input.wishId, objective: input.objective, paths: input.paths ?? [], resources: input.resources ?? [], refs: input.refs ?? [] },
      agentId,
    );
    const claim = this.view().claims[id];
    return { claim, overlaps: this.scan(claim) };
  }

  revise(agentId: string, claimId: string, objective: string, paths: string[], reason: string): Overlap[] {
    this.ledger.append("claim.revised", { claimId, objective, paths, reason }, agentId);
    return this.scan(this.view().claims[claimId]);
  }

  release(agentId: string, claimId: string, status: "released" | "yielded", reason: string): void {
    const c = this.view().claims[claimId];
    if (!c || c.status !== "active") return;
    this.ledger.append("claim.released", { claimId, status, reason }, agentId);
    for (const o of Object.values(this.view().overlaps)) {
      if (o.status === "open" && o.claimIds.includes(claimId)) {
        this.ledger.append("overlap.resolved", { overlapId: o.id, resolution: `${status}: ${reason}` });
      }
    }
  }

  resolve(overlapId: string, resolution: string, actor = "system"): void {
    const o = this.view().overlaps[overlapId];
    if (o && o.status === "open") this.ledger.append("overlap.resolved", { overlapId, resolution }, actor);
  }

  ask(agentId: string, text: string, options: string[] = [], wishId?: string): string {
    const id = `qst_${randomUUID().slice(0, 8)}`;
    this.ledger.append("question.asked", { id, agentId, wishId, text, options, askedAt: new Date().toISOString() }, agentId);
    return id;
  }

  answer(questionId: string, answer: string): void {
    const q = this.view().questions[questionId];
    if (!q) throw new HttpError(404, "no such question");
    if (q.status !== "open") throw new HttpError(409, "question already answered");
    this.ledger.append("question.answered", { questionId, answer }, "human");
  }

  private scan(claim: Claim): Overlap[] {
    const others = Object.values(this.view().claims);
    const openPairs = new Set(
      Object.values(this.view().overlaps)
        .filter((o) => o.status === "open")
        .map((o) => `${o.signal}:${[...o.claimIds].sort().join("|")}`),
    );
    const out: Overlap[] = [];
    for (const d of detectOverlaps(claim, others)) {
      const key = `${d.signal}:${[claim.id, d.other.id].sort().join("|")}`;
      if (openPairs.has(key)) continue;
      const id = `ovl_${randomUUID().slice(0, 8)}`;
      this.ledger.append("overlap.detected", {
        id,
        signal: d.signal,
        claimIds: [d.other.id, claim.id],
        agentIds: [d.other.agentId, claim.agentId],
        refs: d.refs,
        similarity: d.similarity,
        detail: d.detail,
        detectedAt: new Date().toISOString(),
      });
      out.push(this.view().overlaps[id]);
    }
    return out;
  }
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
