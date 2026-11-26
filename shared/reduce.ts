// Pure projection: (state, ledger entry) -> state. Used by the server (authoritative)
// and by the browser (live view), so both always agree on what the ledger means.
import { DEFAULT_WEIGHTS } from "./types.js";
import type { LedgerEntry, Projection, Wish, Timeline, EventKind, EventData } from "./types.js";

export const GENESIS_PREV = "0".repeat(64);

export function emptyProjection(): Projection {
  return {
    headSeq: -1,
    headHash: GENESIS_PREV,
    agents: {},
    claims: {},
    overlaps: {},
    questions: {},
    wishes: {},
    timelines: {},
    checkpoints: [],
    memory: { weights: { ...DEFAULT_WEIGHTS }, picks: 0, lessons: [] },
    notices: [],
  };
}

function patchWish(s: Projection, id: string, at: string, fn: (w: Wish) => Partial<Wish>): Projection {
  const w = s.wishes[id];
  if (!w) return s;
  return { ...s, wishes: { ...s.wishes, [id]: { ...w, ...fn(w), updatedAt: at } } };
}

function patchTimeline(s: Projection, id: string, at: string, fn: (t: Timeline) => Partial<Timeline>): Projection {
  const t = s.timelines[id];
  if (!t) return s;
  return { ...s, timelines: { ...s.timelines, [id]: { ...t, ...fn(t), updatedAt: at } } };
}

function notice(s: Projection, e: LedgerEntry, text: string): Projection {
  const notices = [...s.notices, { seq: e.seq, at: e.ts, text }];
  return { ...s, notices: notices.slice(-50) };
}

function data<K extends EventKind>(e: LedgerEntry, _k: K): EventData[K] {
  return e.data as EventData[K];
}

export function reduce(prev: Projection, e: LedgerEntry): Projection {
  let s: Projection = { ...prev, headSeq: e.seq, headHash: e.hash };
  const at = e.ts;
  switch (e.kind) {
    case "instance.genesis": {
      const d = data(e, "instance.genesis");
      return { ...s, instance: { instanceId: d.instanceId, rootKey: d.rootKey, startedAt: at, boots: 0 } };
    }
    case "instance.booted": {
      const d = data(e, "instance.booted");
      if (s.instance) s = { ...s, instance: { ...s.instance, boots: d.boot, startedAt: at } };
      return s;
    }
    case "ledger.recovered":
      return notice(s, e, `Ledger tail repaired after an unclean stop (${data(e, "ledger.recovered").droppedBytes} bytes dropped).`);
    case "ledger.reimported": {
      const d = data(e, "ledger.reimported");
      return notice(s, e, `Time travel detected: recovered ${d.entries} events from ${d.from}.`);
    }
    case "agent.joined": {
      const d = data(e, "agent.joined");
      return { ...s, agents: { ...s.agents, [d.id]: d } };
    }
    case "agent.left": {
      const d = data(e, "agent.left");
      const a = s.agents[d.agentId];
      return a ? { ...s, agents: { ...s.agents, [a.id]: { ...a, status: "left" } } } : s;
    }
    case "claim.declared": {
      const d = data(e, "claim.declared");
      return { ...s, claims: { ...s.claims, [d.id]: { ...d, status: "active", createdAt: at, updatedAt: at, revision: 0 } } };
    }
    case "claim.revised": {
      const d = data(e, "claim.revised");
      const c = s.claims[d.claimId];
      if (!c) return s;
      return { ...s, claims: { ...s.claims, [c.id]: { ...c, objective: d.objective, paths: d.paths, revision: c.revision + 1, updatedAt: at } } };
    }
    case "claim.released": {
      const d = data(e, "claim.released");
      const c = s.claims[d.claimId];
      if (!c) return s;
      return { ...s, claims: { ...s.claims, [c.id]: { ...c, status: d.status, updatedAt: at } } };
    }
    case "overlap.detected": {
      const d = data(e, "overlap.detected");
      return { ...s, overlaps: { ...s.overlaps, [d.id]: { ...d, status: "open" } } };
    }
    case "overlap.resolved": {
      const d = data(e, "overlap.resolved");
      const o = s.overlaps[d.overlapId];
      if (!o) return s;
      return { ...s, overlaps: { ...s.overlaps, [o.id]: { ...o, status: "resolved", resolution: d.resolution, resolvedAt: at } } };
    }
    case "question.asked": {
      const d = data(e, "question.asked");
      return { ...s, questions: { ...s.questions, [d.id]: { ...d, status: "open" } } };
    }
    case "question.answered": {
      const d = data(e, "question.answered");
      const q = s.questions[d.questionId];
      if (!q) return s;
      return { ...s, questions: { ...s.questions, [q.id]: { ...q, status: "answered", answer: d.answer, answeredAt: at } } };
    }
    case "wish.created": {
      const d = data(e, "wish.created");
      const w: Wish = { ...d, status: "planning", timelines: [], agents: [], createdAt: at, updatedAt: at };
      return { ...s, wishes: { ...s.wishes, [w.id]: w } };
    }
    case "wish.status": {
      const d = data(e, "wish.status");
      return patchWish(s, d.wishId, at, () => ({ status: d.status }));
    }
    case "wish.snapshot": {
      const d = data(e, "wish.snapshot");
      return patchWish(s, d.wishId, at, () => ({ baseSnapshot: d.snapshot }));
    }
    case "timeline.forked": {
      const d = data(e, "timeline.forked");
      const t: Timeline = { ...d, status: "running", steps: [], forkedAt: at, updatedAt: at };
      s = { ...s, timelines: { ...s.timelines, [t.id]: t } };
      return patchWish(s, d.wishId, at, (w) => ({
        timelines: [...w.timelines, t.id],
        agents: w.agents.includes(d.agentId) ? w.agents : [...w.agents, d.agentId],
      }));
    }
    case "timeline.step": {
      const d = data(e, "timeline.step");
      return patchTimeline(s, d.timelineId, at, (t) => ({ steps: [...t.steps, d.step] }));
    }
    case "timeline.completed": {
      const d = data(e, "timeline.completed");
      return patchTimeline(s, d.timelineId, at, () => ({ status: "completed", selfReport: d.selfReport }));
    }
    case "timeline.failed": {
      const d = data(e, "timeline.failed");
      return patchTimeline(s, d.timelineId, at, () => ({ status: "failed", error: d.error }));
    }
    case "timeline.verified": {
      const d = data(e, "timeline.verified");
      return patchTimeline(s, d.timelineId, at, (t) => ({
        verification: d.verification,
        status: t.status === "failed" ? "failed" : "verified",
      }));
    }
    case "wish.ranked": {
      const d = data(e, "wish.ranked");
      return patchWish(s, d.wishId, at, () => ({ ranking: d.ranking }));
    }
    case "wish.chosen": {
      const d = data(e, "wish.chosen");
      s = patchWish(s, d.wishId, at, () => ({ chosen: { timelineId: d.timelineId, diffHash: d.diffHash, by: d.by, at } }));
      const w = s.wishes[d.wishId];
      if (w) {
        for (const tid of w.timelines) {
          s = patchTimeline(s, tid, at, () => ({ status: tid === d.timelineId ? "kept" : "discarded" }));
        }
      }
      return s;
    }
    case "checkpoint.created": {
      const d = data(e, "checkpoint.created");
      return { ...s, checkpoints: [...s.checkpoints.filter((c) => c.id !== d.checkpoint.id), d.checkpoint] };
    }
    case "checkpoint.restored": {
      const d = data(e, "checkpoint.restored");
      return notice(s, e, `Restored checkpoint ${d.checkpointId}: ${d.reason}`);
    }
    case "wish.committed": {
      const d = data(e, "wish.committed");
      return patchWish(s, d.wishId, at, () => ({ commit: d.commit }));
    }
    case "wish.failed": {
      const d = data(e, "wish.failed");
      return patchWish(s, d.wishId, at, () => ({ status: "failed", error: d.error }));
    }
    case "memory.learned": {
      const d = data(e, "memory.learned");
      const lessons = [...s.memory.lessons, { at, text: d.lesson }].slice(-30);
      return { ...s, memory: { weights: d.weights, picks: s.memory.picks + 1, lessons } };
    }
    default:
      return s;
  }
}
