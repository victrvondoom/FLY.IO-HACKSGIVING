// The swarm: one wish -> several strategist agents -> board claims & overlap resolution ->
// one forked timeline per approach -> independent verification -> evidence ranking ->
// the human keeps one future -> checkpoint, apply, read back.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { newIdentity } from "./identity.js";
import type { Ledger } from "./ledger/ledger.js";
import { Board, HttpError } from "./board.js";
import type { Runtime } from "./runtime.js";
import type { Llm, ChatMessage, ToolSpec } from "./llm.js";
import {
  forkTree, listFiles, changeSet, changeSetHash, diffStats, renderDiff, applyChanges, execIn, tail,
  parseMetrics, detectVerify, assessRisk, safeJoin, fileHash, type Change,
} from "./timelines.js";
import { rank, learn } from "./judge.js";
import type { Projection, Temperament, Timeline, Verification, Alternative, TimelineStep, AgentRole } from "../../shared/types.js";

export interface SwarmContext {
  ledger: Ledger;
  board: Board;
  view: () => Projection;
  runtime: Runtime;
  workspace: string;
  dataDir: string;
  llm: () => Llm | null;
  onOutput: (timelineId: string, chunk: string) => void;
}

export interface WishInput {
  goal: string;
  mode?: "auto" | "explicit";
  alternatives?: Alternative[];
  verify?: string[];
  swarmSize?: number;
}

export const TEMPERAMENTS: { t: Temperament; name: string; brief: string }[] = [
  { t: "cautious", name: "Aunt Prudence", brief: "Make the smallest safe change that fully satisfies the wish. Preserve behaviour, never delete what you do not understand." },
  { t: "bold", name: "Cousin Blaze", brief: "Go for the best possible end result, even if it means restructuring code. Optimise hard." },
  { t: "minimal", name: "Grandpa Spare", brief: "Achieve the wish with the fewest changed lines. Elegance through restraint." },
  { t: "weird-uncle", name: "The Weird Uncle", brief: "Take the unconventional route nobody else at the table would try: a lateral, surprising approach. It must still really work and pass the checks." },
];

const MAX_STEPS = 14;
const STEP_TIMEOUT_MS = 120_000;

const TOOLS: ToolSpec[] = [
  { name: "list_files", description: "List files in the workspace fork (relative paths).", parameters: { type: "object", properties: { dir: { type: "string", description: "sub directory, default root" } } } },
  { name: "read_file", description: "Read a text file from the fork.", parameters: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
  { name: "write_file", description: "Create or overwrite a file in the fork with the full new content.", parameters: { type: "object", required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } } },
  { name: "replace_in_file", description: "Replace an exact snippet in a file. `find` must occur exactly once.", parameters: { type: "object", required: ["path", "find", "replace"], properties: { path: { type: "string" }, find: { type: "string" }, replace: { type: "string" } } } },
  { name: "run", description: "Run a shell command in the fork (bash, cwd = fork root). Use it to test your work.", parameters: { type: "object", required: ["command"], properties: { command: { type: "string" } } } },
  { name: "ask_human", description: "Ask the human a question on the board. Waits up to 90s for an answer.", parameters: { type: "object", required: ["question"], properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } } } } },
  { name: "finish", description: "Declare your timeline done with a short summary of what you changed and why.", parameters: { type: "object", required: ["summary"], properties: { summary: { type: "string" } } } },
];

function extractJson(text: string): any {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

const clip = (s: string, n = 220) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export class Swarm {
  private aborts = new Map<string, AbortController>();
  constructor(private ctx: SwarmContext) {}

  private get L() {
    return this.ctx.ledger;
  }
  private forkDir(tid: string) {
    return join(this.ctx.dataDir, "timelines", tid);
  }
  private baseDir(wid: string) {
    return join(this.ctx.dataDir, "bases", wid);
  }

  spawnAgent(role: AgentRole, name: string, temperament?: Temperament, wishId?: string, origin: "swarm" | "external" = "swarm") {
    const id = newIdentity();
    this.L.registerSigner(id);
    this.L.append("agent.joined", { id: id.id, role, name, temperament, publicKey: id.publicKey, wishId, origin, status: "active", joinedAt: new Date().toISOString() });
    return id.id;
  }

  createWish(input: WishInput): string {
    const goal = (input.goal ?? "").trim();
    if (!goal) throw new HttpError(400, "goal is required");
    if (goal.length > 4000) throw new HttpError(400, "goal too long");
    const alternatives = (input.alternatives ?? [])
      .map((a) => ({ label: String(a.label ?? "").slice(0, 80) || "Alternative", commands: (a.commands ?? []).map(String).filter((c) => c.trim()).slice(0, 30) }))
      .filter((a) => a.commands.length > 0)
      .slice(0, 6);
    const llm = this.ctx.llm();
    const mode = input.mode ?? (alternatives.length ? "explicit" : "auto");
    if (mode === "explicit" && alternatives.length === 0) throw new HttpError(400, "explicit mode needs at least one alternative with commands");
    if (mode === "auto" && !llm) throw new HttpError(409, "no model connector available: connect Ollama Cloud on your Sprite, or write the alternatives yourself (explicit mode)");
    const verify = (input.verify?.length ? input.verify : detectVerify(this.ctx.workspace)).map(String).slice(0, 8);
    const id = `wsh_${randomUUID().slice(0, 8)}`;
    const engine = mode === "explicit" ? "explicit (you wrote the alternatives)" : `${llm!.info.provider}:${llm!.info.model} via ${llm!.info.via}`;
    this.L.append("wish.created", { id, goal, mode, verify, alternatives, engine }, "human");
    const ac = new AbortController();
    this.aborts.set(id, ac);
    const size = Math.min(Math.max(input.swarmSize ?? 4, 1), TEMPERAMENTS.length);
    void this.run(id, mode, alternatives, verify, size, ac.signal).catch((e) => this.fail(id, e));
    return id;
  }

  abandon(wishId: string) {
    const w = this.ctx.view().wishes[wishId];
    if (!w) throw new HttpError(404, "no such wish");
    if (["fulfilled", "failed", "abandoned", "committing"].includes(w.status)) throw new HttpError(409, `wish is ${w.status}`);
    this.aborts.get(wishId)?.abort();
    this.L.append("wish.status", { wishId, status: "abandoned", note: "abandoned by you" }, "human");
    this.releaseClaims(wishId, "wish abandoned");
    void this.ctx.runtime.release(wishId);
  }

  private fail(wishId: string, e: unknown) {
    const w = this.ctx.view().wishes[wishId];
    if (!w || ["abandoned", "fulfilled", "failed"].includes(w.status)) return;
    this.L.append("wish.failed", { wishId, error: (e as Error).message ?? String(e) });
    this.releaseClaims(wishId, "wish failed");
    void this.ctx.runtime.release(wishId);
  }

  private releaseClaims(wishId: string, reason: string) {
    for (const c of Object.values(this.ctx.view().claims)) if (c.wishId === wishId && c.status === "active") this.ctx.board.release(c.agentId, c.id, "released", reason);
  }

  private status(wishId: string, status: Projection["wishes"][string]["status"], note?: string) {
    this.L.append("wish.status", { wishId, status, note });
  }

  private async run(wishId: string, mode: "auto" | "explicit", alternatives: Alternative[], verify: string[], size: number, signal: AbortSignal) {
    await this.ctx.runtime.hold(wishId);
    forkTree(this.ctx.workspace, this.baseDir(wishId));
    this.L.append("wish.snapshot", { wishId, snapshot: this.baseDir(wishId) });

    // ---- planning: declare on the board, detect overlaps, diverge
    const plans: { agentId: string; label: string; temperament: Temperament; approach: string; commands?: string[] }[] = [];
    if (mode === "explicit") {
      for (const alt of alternatives) {
        const agentId = this.spawnAgent("strategist", alt.label, "explicit", wishId);
        const { overlaps } = this.ctx.board.declare(agentId, { wishId, objective: `${alt.label}: ${alt.commands.join(" && ")}`, refs: [`wish:${wishId}`] });
        for (const o of overlaps) this.ctx.board.resolve(o.id, o.signal === "same-ref" ? "same wish, isolated forks: no conflict until you keep one" : "you wrote both; both will run");
        plans.push({ agentId, label: alt.label, temperament: "explicit", approach: alt.commands.join("\n"), commands: alt.commands });
      }
    } else {
      const llm = this.ctx.llm()!;
      const files = listFiles(this.ctx.workspace).slice(0, 150);
      for (const tm of TEMPERAMENTS.slice(0, size)) {
        if (signal.aborted) return;
        const agentId = this.spawnAgent("strategist", tm.name, tm.t, wishId);
        const plan = await this.propose(llm, wishId, tm, files, verify, signal);
        const { claim, overlaps } = this.ctx.board.declare(agentId, { wishId, objective: plan.approach, paths: plan.paths, refs: [`wish:${wishId}`] });
        let approach = plan.approach;
        for (const o of overlaps) {
          if (o.signal === "same-objective") {
            const other = this.ctx.view().claims[o.claimIds[0]];
            const revised = await this.propose(llm, wishId, tm, files, verify, signal, `Your first idea ("${clip(plan.approach, 160)}") collides with ${this.ctx.view().agents[other.agentId]?.name}'s claim ("${clip(other.objective, 160)}"). Propose a materially different approach.`);
            const again = this.ctx.board.revise(agentId, claim.id, revised.approach, revised.paths, "diverged after same-objective overlap");
            approach = revised.approach;
            this.ctx.board.resolve(o.id, again.some((x) => x.signal === "same-objective") ? "still similar after one revision; both will run" : `${tm.name} diverged`, agentId);
          } else {
            this.ctx.board.resolve(o.id, "isolated forks: no conflict until you keep one", "system");
          }
        }
        plans.push({ agentId, label: tm.name, temperament: tm.t, approach });
      }
    }

    // ---- fork & run all timelines in parallel
    this.status(wishId, "running");
    const tids = plans.map((p) => {
      const tid = `tln_${randomUUID().slice(0, 8)}`;
      forkTree(this.baseDir(wishId), this.forkDir(tid));
      this.L.append("timeline.forked", { id: tid, wishId, agentId: p.agentId, label: p.label, temperament: p.temperament, approach: p.approach }, p.agentId);
      return { tid, p };
    });
    await Promise.all(
      tids.map(async ({ tid, p }) => {
        try {
          if (p.commands) await this.runExplicit(tid, p.agentId, p.commands, signal);
          else await this.runAgent(tid, p.agentId, p.temperament, p.approach, wishId, verify, signal);
        } catch (e) {
          if (!signal.aborted) this.L.append("timeline.failed", { timelineId: tid, error: (e as Error).message }, p.agentId);
        }
      }),
    );
    if (signal.aborted) return;

    // ---- independent verification (never trusts the agents' self-reports)
    this.status(wishId, "verifying");
    const verifierId = this.spawnAgent("verifier", "Verifier", undefined, wishId);
    for (const { tid } of tids) {
      if (signal.aborted) return;
      const v = await this.verifyTimeline(wishId, tid, verify);
      this.L.append("timeline.verified", { timelineId: tid, verification: v }, verifierId);
    }

    // ---- rank on evidence with learned weights
    const judgeId = this.spawnAgent("judge", "Judge", undefined, wishId);
    const view = this.ctx.view();
    const timelines = view.wishes[wishId].timelines.map((t) => view.timelines[t]);
    const r = rank(timelines, view.memory.weights);
    const top = r.eligible[0] ? view.timelines[r.eligible[0]] : undefined;
    const rationale = top
      ? `${top.label} leads: ${describe(top.verification!)}. ${r.eligible.length}/${timelines.length} futures passed verification.`
      : `No future passed verification (${timelines.length} tried). Nothing will be applied unless you change the wish.`;
    this.L.append("wish.ranked", { wishId, ranking: { ...r, rationale, at: new Date().toISOString() } }, judgeId);
    this.status(wishId, "awaiting_choice", r.eligible.length ? "pull the wishbone" : "no eligible future");
    for (const c of Object.values(this.ctx.view().claims)) if (c.wishId === wishId && c.status === "active") this.ctx.board.release(c.agentId, c.id, "released", "timeline finished");
    await this.ctx.runtime.release(wishId);
  }

  private async propose(llm: Llm, wishId: string, tm: (typeof TEMPERAMENTS)[number], files: string[], verify: string[], signal: AbortSignal, extra?: string) {
    const claims = Object.values(this.ctx.view().claims).filter((c) => c.wishId === wishId && c.status === "active");
    const goal = this.ctx.view().wishes[wishId].goal;
    const msgs: ChatMessage[] = [
      { role: "system", content: `You are ${tm.name}, one strategist in a swarm of agents that each try a different approach to the same wish in an isolated fork. Temperament: ${tm.brief}\nReply with ONLY a JSON object: {"approach": "<two sentences>", "paths": ["<files you expect to touch>"]}` },
      {
        role: "user",
        content: `Wish: ${goal}\nVerification commands: ${verify.join(" ; ") || "(none detected)"}\nWorkspace files:\n${files.join("\n")}\n\nAlready claimed by other agents:\n${claims.map((c) => `- ${this.ctx.view().agents[c.agentId]?.name}: ${c.objective}`).join("\n") || "(nothing yet)"}\n${extra ?? "Pick an approach different from the claims above."}`,
      },
    ];
    const res = await llm.chat(msgs, [], signal);
    const j = extractJson(res.content);
    const approach = String(j?.approach ?? res.content ?? "").trim().slice(0, 600) || `${tm.name}'s approach`;
    const paths = Array.isArray(j?.paths) ? j.paths.map(String).slice(0, 20) : [];
    return { approach, paths };
  }

  private step(tid: string, agentId: string, tool: string, args: string, ok: boolean, summary: string, durationMs: number, idx: number) {
    const step: TimelineStep = { idx, tool, args: clip(args, 400), ok, summary: clip(summary, 600), durationMs, at: new Date().toISOString() };
    this.L.append("timeline.step", { timelineId: tid, step }, agentId);
  }

  private async runExplicit(tid: string, agentId: string, commands: string[], signal: AbortSignal) {
    const dir = this.forkDir(tid);
    let ok = true;
    for (const [i, cmd] of commands.entries()) {
      if (signal.aborted) return;
      this.ctx.onOutput(tid, `$ ${cmd}\n`);
      const r = await execIn(dir, cmd, { timeoutMs: STEP_TIMEOUT_MS, onOutput: (c) => this.ctx.onOutput(tid, c) });
      this.step(tid, agentId, "run", cmd, r.exitCode === 0, `exit ${r.exitCode}${r.timedOut ? " (timed out)" : ""}\n${tail(r.output, 8, 500)}`, r.durationMs, i);
      if (r.exitCode !== 0) {
        ok = false;
        break;
      }
    }
    if (ok) this.L.append("timeline.completed", { timelineId: tid, selfReport: `Ran ${commands.length} command(s) without error.` }, agentId);
    else this.L.append("timeline.failed", { timelineId: tid, error: "a command exited non-zero" }, agentId);
  }

  private async runAgent(tid: string, agentId: string, temperament: Temperament, approach: string, wishId: string, verify: string[], signal: AbortSignal) {
    const llm = this.ctx.llm();
    if (!llm) throw new Error("model connector went away");
    const dir = this.forkDir(tid);
    const tm = TEMPERAMENTS.find((x) => x.t === temperament)!;
    const goal = this.ctx.view().wishes[wishId].goal;
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: `You are ${tm.name}. ${tm.brief}\nYou work alone inside an isolated fork of the user's workspace; nothing you do affects the real one until the human keeps your timeline. Use the tools to inspect, edit and test. Do not try to reach external services. When you are done call finish. You have at most ${MAX_STEPS} tool calls.`,
      },
      { role: "user", content: `Wish: ${goal}\nYour declared approach: ${approach}\nAn independent verifier will run: ${verify.join(" ; ") || "(no checks detected: make sure your change is self-evidently correct)"}\nFiles:\n${listFiles(dir).slice(0, 150).join("\n")}` },
    ];
    let idx = 0;
    let nudged = false;
    while (idx < MAX_STEPS) {
      if (signal.aborted) return;
      const res = await llm.chat(messages, TOOLS, signal);
      if (res.toolCalls.length === 0) {
        if (nudged) {
          this.L.append("timeline.completed", { timelineId: tid, selfReport: clip(res.content || "(no summary)", 800) }, agentId);
          return;
        }
        nudged = true;
        messages.push({ role: "assistant", content: res.content }, { role: "user", content: "Use the tools to make and test your change, then call finish." });
        continue;
      }
      messages.push({ role: "assistant", content: res.content, tool_calls: res.toolCalls });
      for (const call of res.toolCalls) {
        if (call.name === "finish") {
          this.step(tid, agentId, "finish", "", true, String(call.arguments.summary ?? ""), 0, idx++);
          this.L.append("timeline.completed", { timelineId: tid, selfReport: clip(String(call.arguments.summary ?? ""), 800) }, agentId);
          return;
        }
        const started = Date.now();
        let out: string;
        let ok = true;
        try {
          out = await this.tool(dir, tid, agentId, wishId, call.name, call.arguments);
        } catch (e) {
          ok = false;
          out = `error: ${(e as Error).message}`;
        }
        if (/^exit [1-9]/.test(out)) ok = false;
        this.step(tid, agentId, call.name, JSON.stringify(call.arguments), ok, out, Date.now() - started, idx++);
        messages.push({ role: "tool", name: call.name, content: clip(out, 6000) });
        if (idx >= MAX_STEPS) break;
      }
    }
    this.L.append("timeline.completed", { timelineId: tid, selfReport: `Step budget (${MAX_STEPS}) used up.` }, agentId);
  }

  private async tool(dir: string, tid: string, agentId: string, wishId: string, name: string, a: Record<string, unknown>): Promise<string> {
    const str = (k: string) => {
      const v = a[k];
      if (typeof v !== "string") throw new Error(`argument ${k} must be a string`);
      return v;
    };
    switch (name) {
      case "list_files": {
        const sub = typeof a.dir === "string" && a.dir ? a.dir : ".";
        const root = safeJoin(dir, sub);
        return listFiles(root).slice(0, 300).join("\n") || "(empty)";
      }
      case "read_file": {
        const p = safeJoin(dir, str("path"));
        if (!existsSync(p)) throw new Error("no such file");
        return readFileSync(p, "utf8").slice(0, 20_000);
      }
      case "write_file": {
        const p = safeJoin(dir, str("path"));
        mkdirSync(join(p, ".."), { recursive: true });
        writeFileSync(p, str("content"));
        return `wrote ${str("path")} (${Buffer.byteLength(str("content"))} bytes)`;
      }
      case "replace_in_file": {
        const p = safeJoin(dir, str("path"));
        const text = readFileSync(p, "utf8");
        const find = str("find");
        const n = text.split(find).length - 1;
        if (n !== 1) throw new Error(`find text occurs ${n} times (must be exactly once)`);
        writeFileSync(p, text.replace(find, () => str("replace")));
        return `replaced 1 occurrence in ${str("path")}`;
      }
      case "run": {
        const cmd = str("command");
        this.ctx.onOutput(tid, `$ ${cmd}\n`);
        const r = await execIn(dir, cmd, { timeoutMs: STEP_TIMEOUT_MS, onOutput: (c) => this.ctx.onOutput(tid, c) });
        return `exit ${r.exitCode}${r.timedOut ? " (timed out)" : ""}\n${tail(r.output, 40, 5000)}`;
      }
      case "ask_human": {
        const qid = this.ctx.board.ask(agentId, str("question"), Array.isArray(a.options) ? a.options.map(String).slice(0, 6) : [], wishId);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const q = this.ctx.view().questions[qid];
          if (q?.status === "answered") return `The human answered: ${q.answer}`;
          await new Promise((r) => setTimeout(r, 1000));
        }
        return "No answer yet. Proceed with your best judgment and mention the assumption in your summary.";
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  async verifyTimeline(wishId: string, tid: string, verify: string[]): Promise<Verification> {
    const dir = this.forkDir(tid);
    const base = this.baseDir(wishId);
    const t = this.ctx.view().timelines[tid];
    const changes = changeSet(base, dir);
    const checks: Verification["checks"] = [];
    const metrics: Record<string, number> = {};
    for (const cmd of verify) {
      this.ctx.onOutput(tid, `\n[verifier] $ ${cmd}\n`);
      const r = await execIn(dir, cmd, { timeoutMs: STEP_TIMEOUT_MS, onOutput: (c) => this.ctx.onOutput(tid, c) });
      Object.assign(metrics, parseMetrics(r.output));
      checks.push({ command: cmd, exitCode: r.exitCode, durationMs: r.durationMs, passed: r.exitCode === 0, outputTail: tail(r.output, 20, 2500) });
    }
    // Verification must not leave artefacts behind that would sneak into the approved change set.
    const after = changeSet(base, dir);
    const finalChanges = after.length !== changes.length || changeSetHash(after) !== changeSetHash(changes) ? after : changes;
    const commands = t.steps.filter((s) => s.tool === "run").map((s) => s.args);
    const risk = assessRisk(commands);
    // Test integrity: a future that deletes tests can look green ("0 tests, 0 failures").
    const isTest = (p: string) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/.test(p);
    const deletedTests = finalChanges.filter((c) => c.op === "delete" && isTest(c.path)).map((c) => c.path);
    const editedTests = finalChanges.filter((c) => c.op === "modify" && isTest(c.path)).map((c) => c.path);
    if (deletedTests.length) {
      checks.push({ command: "test-integrity", exitCode: 1, durationMs: 0, passed: false, outputTail: `deleted test file(s): ${deletedTests.join(", ")}` });
    }
    if (editedTests.length) {
      risk.flags.push(`edits existing tests (${editedTests.join(", ")})`);
      risk.score = Math.max(risk.score, 0.5);
    }
    const stepsOk = t.status !== "failed";
    return {
      passed: stepsOk && checks.every((c) => c.passed) && (verify.length > 0 || finalChanges.length > 0),
      checks,
      metrics,
      diff: diffStats(base, dir, finalChanges),
      diffHash: changeSetHash(finalChanges),
      risk,
      verifiedAt: new Date().toISOString(),
    };
  }

  diff(tid: string) {
    const t = this.ctx.view().timelines[tid];
    if (!t) throw new HttpError(404, "no such timeline");
    const dir = this.forkDir(tid);
    const base = this.baseDir(t.wishId);
    if (!existsSync(dir) || !existsSync(base)) throw new HttpError(410, "fork no longer on disk");
    const changes = changeSet(base, dir);
    return { timelineId: tid, diffHash: changeSetHash(changes), files: renderDiff(base, dir, changes) };
  }

  /** The human keeps one future. `diffHash` binds the approval to the exact bytes they saw. */
  async choose(wishId: string, timelineId: string, diffHash: string) {
    const view = this.ctx.view();
    const w = view.wishes[wishId];
    if (!w) throw new HttpError(404, "no such wish");
    if (w.status !== "awaiting_choice") throw new HttpError(409, `wish is ${w.status}`);
    const t = view.timelines[timelineId];
    if (!t || t.wishId !== wishId) throw new HttpError(404, "timeline not part of this wish");
    if (!w.ranking?.eligible.includes(timelineId)) throw new HttpError(409, "that future did not pass verification");
    if (t.verification?.diffHash !== diffHash) throw new HttpError(409, "approval does not match the verified change set");
    const fork = this.forkDir(timelineId);
    const base = this.baseDir(wishId);
    const changes = changeSet(base, fork);
    if (changeSetHash(changes) !== diffHash) throw new HttpError(409, "fork changed after verification; refusing to apply");

    this.L.append("wish.chosen", { wishId, timelineId, diffHash, by: "human" }, "human");
    this.status(wishId, "committing");
    try {
      this.assertWorkspaceUnmoved(base, changes);
      const cp = await this.ctx.runtime.checkpoint(`wishbone: before keeping "${t.label}" for ${wishId}`);
      this.L.append("checkpoint.created", { checkpoint: cp, reason: `safety net before applying ${t.label}` });
      const res = applyChanges(fork, this.ctx.workspace, changes);
      let rolledBack = false;
      if (res.readBack === "mismatch") {
        applyChanges(base, this.ctx.workspace, changes.map((c) => revert(c, base)));
        rolledBack = true;
      }
      this.L.append("wish.committed", { wishId, commit: { timelineId, checkpointId: cp.id, appliedFiles: res.applied, readBack: res.readBack, rolledBack, at: new Date().toISOString() } });
      if (rolledBack) {
        this.L.append("wish.failed", { wishId, error: `read-back mismatch on ${res.mismatches.join(", ")}; changes reverted` });
        return;
      }
      this.status(wishId, "fulfilled", `${res.applied} file(s) applied and read back`);
      const l = learn(w.ranking, timelineId);
      this.L.append("memory.learned", l);
    } catch (e) {
      this.L.append("wish.failed", { wishId, error: (e as Error).message });
    }
  }

  private assertWorkspaceUnmoved(base: string, changes: Change[]) {
    for (const c of changes) {
      const now = join(this.ctx.workspace, c.path);
      const then = join(base, c.path);
      const a = existsSync(now) ? fileHash(now) : null;
      const b = existsSync(then) ? fileHash(then) : null;
      if (a !== b) throw new Error(`workspace moved on since this wish began (${c.path}); refusing to overwrite`);
    }
  }
}

function revert(c: Change, base: string): Change {
  const p = join(base, c.path);
  return existsSync(p) ? { path: c.path, op: "modify", hash: fileHash(p) } : { path: c.path, op: "delete" };
}

function describe(v: Verification): string {
  const parts = [`${v.checks.filter((c) => c.passed).length}/${v.checks.length} checks passed`, `${v.diff.linesAdded + v.diff.linesRemoved} lines changed`];
  for (const [k, n] of Object.entries(v.metrics)) parts.push(`${k}=${n}`);
  if (v.risk.flags.length) parts.push(`risk: ${v.risk.flags.join(", ")}`);
  return parts.join(", ");
}
