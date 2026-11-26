import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, verifyChain } from "../src/ledger/ledger.js";
import { canonical } from "../src/ledger/canonical.js";
import { loadOrCreateRoot, newIdentity } from "../src/identity.js";
import { detectOverlaps, tokens, jaccard } from "../src/board.js";
import { rank, learn } from "../src/judge.js";
import { parseGatewayList } from "../src/gateway.js";
import { changeSet, changeSetHash, applyChanges, assessRisk, parseMetrics, safeJoin, lineDiff } from "../src/timelines.js";
import { DEFAULT_WEIGHTS, type Claim, type Timeline } from "../../shared/types.js";

const tmp = () => mkdtempSync(join(tmpdir(), "wb-"));

function freshLedger() {
  const dir = tmp();
  const root = loadOrCreateRoot(join(dir, "root.pem"));
  const ledger = new Ledger(join(dir, "ledger.jsonl"), root);
  ledger.append("instance.genesis", { instanceId: "wb_test", rootKey: root.publicKey });
  return { dir, root, ledger, path: join(dir, "ledger.jsonl") };
}

test("canonical JSON is key-order independent", () => {
  assert.equal(canonical({ b: 1, a: { d: [1, 2], c: "x" } }), canonical({ a: { c: "x", d: [1, 2] }, b: 1 }));
  assert.throws(() => canonical({ x: NaN }));
});

test("ledger chains, signs and verifies; agent events need the agent's own key", () => {
  const { ledger } = freshLedger();
  const agent = newIdentity();
  ledger.registerSigner(agent);
  ledger.append("agent.joined", { id: agent.id, role: "strategist", name: "A", publicKey: agent.publicKey, origin: "swarm", status: "active", joinedAt: new Date().toISOString() });
  ledger.append("claim.declared", { id: "c1", agentId: agent.id, objective: "fix it", paths: [], resources: [], refs: [] }, agent.id);
  const r = ledger.verify();
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.equal(r.entries, 3);
  assert.throws(() => ledger.append("claim.declared", { id: "c2", agentId: "agt_nobody", objective: "x", paths: [], resources: [], refs: [] }, "agt_nobody"));
});

test("tampering with any entry is detected", () => {
  const { ledger, path, root } = freshLedger();
  ledger.append("wish.created", { id: "w1", goal: "make pie", mode: "explicit", verify: [], alternatives: [], engine: "explicit" }, "human");
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const e = JSON.parse(lines[1]);
  e.data.goal = "make cake";
  const r = verifyChain([JSON.parse(lines[0]), e], root.publicKey);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /hash mismatch/);
});

test("a forged signature from an impostor key is rejected", () => {
  const { ledger, path, root } = freshLedger();
  const real = newIdentity();
  ledger.registerSigner(real);
  ledger.append("agent.joined", { id: real.id, role: "strategist", name: "Real", publicKey: real.publicKey, origin: "swarm", status: "active", joinedAt: "t" });
  ledger.append("claim.declared", { id: "c", agentId: real.id, objective: "x", paths: [], resources: [], refs: [] }, real.id);
  const entries = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  entries[2].sig = newIdentity().sign(entries[2].hash); // same role name, different key
  const r = verifyChain(entries, root.publicKey);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(" "), /bad signature/);
});

test("a torn final write is repaired on reopen", () => {
  const { dir, ledger, path } = freshLedger();
  ledger.append("wish.status", { wishId: "w", status: "running" });
  appendFileSync(path, '{"v":1,"seq":2,"ts":"2026');
  const reopened = new Ledger(path, loadOrCreateRoot(join(dir, "root.pem")));
  assert.equal(reopened.size, 2);
  assert.ok(reopened.repairedBytes > 0);
  assert.equal(reopened.verify().ok, true);
});

test("time travel: a longer copy of our own chain is re-imported, a foreign chain is not", () => {
  const { dir, ledger, path, root } = freshLedger();
  ledger.append("wish.status", { wishId: "w", status: "running" });
  const rolledBack = join(dir, "rolled.jsonl");
  copyFileSync(path, rolledBack); // what the checkpoint restore leaves behind
  ledger.append("wish.status", { wishId: "w", status: "verifying" });
  ledger.append("wish.status", { wishId: "w", status: "awaiting_choice" });
  const future = join(dir, "future.jsonl");
  copyFileSync(path, future); // what the read-only checkpoint mount still holds
  const restored = new Ledger(rolledBack, root);
  assert.equal(restored.size, 2);
  assert.equal(restored.reimportFrom(future), 2);
  assert.equal(restored.size, 4);
  assert.equal(restored.verify().ok, true);
  const other = freshLedger();
  other.ledger.append("wish.status", { wishId: "x", status: "running" });
  other.ledger.append("wish.status", { wishId: "x", status: "running" });
  other.ledger.append("wish.status", { wishId: "x", status: "running" });
  other.ledger.append("wish.status", { wishId: "x", status: "running" });
  assert.equal(restored.reimportFrom(other.path), 0);
});

const claim = (id: string, agentId: string, objective: string, extra: Partial<Claim> = {}): Claim => ({
  id, agentId, objective, paths: [], resources: [], refs: [], status: "active", createdAt: "", updatedAt: "", revision: 0, ...extra,
});

test("board reports DIBS overlap signals between different agents only", () => {
  const a = claim("a", "agt_1", "Memoize the oven planner with a cache keyed by menu", { paths: ["src/roast.js"], refs: ["issue:7"] });
  const b = claim("b", "agt_2", "Cache the oven planner results keyed by the menu", { paths: ["src/"], refs: ["issue:7"] });
  const c = claim("c", "agt_1", "Memoize the oven planner with a cache keyed by menu");
  const found = detectOverlaps(b, [a, c]);
  const signals = found.filter((f) => f.other.id === "a").map((f) => f.signal).sort();
  assert.deepEqual(signals, ["same-objective", "same-path", "same-ref"]);
  assert.equal(detectOverlaps(c, [a]).length, 0, "same agent never collides with itself");
  assert.ok(jaccard(tokens("rewrite planner as dynamic programming"), tokens("add a README section")) < 0.2);
});

function tl(id: string, opts: { passed: boolean; lines: number; ms?: number; risk?: number }): Timeline {
  return {
    id, wishId: "w", agentId: id, label: id, temperament: "cautious", approach: "", status: "verified", steps: [], forkedAt: "", updatedAt: "",
    verification: {
      passed: opts.passed,
      checks: [{ command: "t", exitCode: opts.passed ? 0 : 1, durationMs: 1, passed: opts.passed, outputTail: "" }],
      metrics: opts.ms === undefined ? {} : { ms: opts.ms },
      diff: { added: [], modified: ["f"], deleted: [], linesAdded: opts.lines, linesRemoved: 0 },
      diffHash: id, risk: { score: opts.risk ?? 0, flags: [] }, verifiedAt: "",
    },
  };
}

test("judge ranks on evidence; failed timelines are never eligible", () => {
  const r = rank([tl("fast", { passed: true, lines: 80, ms: 2 }), tl("broken", { passed: false, lines: 2, ms: 1 }), tl("tiny", { passed: true, lines: 4, ms: 200 })], DEFAULT_WEIGHTS);
  assert.deepEqual(r.eligible.sort(), ["fast", "tiny"]);
  assert.equal(r.order.at(-1), "broken");
});

test("judge learns from the future you keep", () => {
  const r = rank([tl("fast", { passed: true, lines: 300, ms: 2 }), tl("tiny", { passed: true, lines: 3, ms: 150 })], DEFAULT_WEIGHTS);
  const top = r.order[0];
  const other = r.order[1];
  const l = learn({ ...r, rationale: "", at: "" }, other);
  const rerank = rank([tl("fast", { passed: true, lines: 300, ms: 2 }), tl("tiny", { passed: true, lines: 3, ms: 150 })], l.weights);
  assert.ok(rerank.scores[other] - rerank.scores[top] > r.scores[other] - r.scores[top], "margin moves toward the kept future");
  assert.match(l.lesson, /ranked #2/);
});

test("gateway list parser tolerates shapes and separates connected from available", () => {
  const list = parseGatewayList({
    connected: [{ provider: "ollama", name: "Ollama Cloud", gateway_base_url: "https://api.sprites.dev/v1/gateway/ollama/conn_1" }],
    available: [{ provider: "slack", setup_url: "https://fly.io/x" }],
  });
  assert.equal(list.find((c) => c.provider === "ollama")?.status, "connected");
  assert.equal(list.find((c) => c.provider === "slack")?.status, "available");
});

test("change sets bind exact bytes and apply with read-back", () => {
  const base = tmp();
  const fork = tmp();
  const target = tmp();
  for (const d of [base, target]) {
    writeFileSync(join(d, "a.txt"), "one\n");
    writeFileSync(join(d, "gone.txt"), "bye\n");
  }
  writeFileSync(join(fork, "a.txt"), "one\ntwo\n");
  writeFileSync(join(fork, "new.txt"), "hi\n");
  const cs = changeSet(base, fork);
  assert.deepEqual(cs.map((c) => `${c.op}:${c.path}`), ["modify:a.txt", "delete:gone.txt", "add:new.txt"]);
  const h = changeSetHash(cs);
  writeFileSync(join(fork, "new.txt"), "HI\n");
  assert.notEqual(changeSetHash(changeSet(base, fork)), h, "any byte change alters the approval hash");
  writeFileSync(join(fork, "new.txt"), "hi\n");
  const res = applyChanges(fork, target, cs);
  assert.equal(res.readBack, "match");
  assert.equal(readFileSync(join(target, "a.txt"), "utf8"), "one\ntwo\n");
  assert.throws(() => safeJoin(target, "../../etc/passwd"));
});

test("risk, metrics and line diff helpers", () => {
  assert.ok(assessRisk(["rm -rf ~ "]).score >= 0.9);
  assert.equal(assessRisk(["npm test"]).score, 0);
  assert.deepEqual(parseMetrics("x\nWISHBONE_METRIC ms=12.5\nWISHBONE_METRIC size=3"), { ms: 12.5, size: 3 });
  const d = lineDiff(["a", "b", "c"], ["a", "c", "d"]);
  assert.equal(d.filter((l) => l.op === "+").length, 1);
  assert.equal(d.filter((l) => l.op === "-").length, 1);
});
