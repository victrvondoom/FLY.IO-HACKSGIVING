// End-to-end over real HTTP against a real server process-in-test, with the real starter
// workspace and real shell commands. The only test double is the model in the "auto" test:
// a scripted server that speaks Ollama's /api/chat tool-calling protocol.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start, defaultConfig } from "../src/index.js";

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function boot(env: Record<string, string> = {}) {
  Object.assign(process.env, { WISHBONE_RUNTIME: "local", WISHBONE_GATEWAY_LIST: "http://127.0.0.1:9/none", OLLAMA_HOST: "http://127.0.0.1:9", ...env });
  const dataDir = mkdtempSync(join(tmpdir(), "wb-e2e-"));
  const s = await start({ ...defaultConfig(), dataDir, workspace: join(dataDir, "workspace"), port: 0, host: "127.0.0.1", staticDir: undefined, token: "test-token", discoverEveryMs: 3_600_000 });
  servers.push(s);
  await s.discover();
  const base = `http://127.0.0.1:${s.port}`;
  const api = async (method: string, path: string, body?: unknown, token = "test-token") => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: (await r.json()) as any };
  };
  return { s, api, dataDir, workspace: join(dataDir, "workspace") };
}

async function until<T>(fn: () => T | undefined, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting");
}

test("auth: API refuses requests without the owner token", async () => {
  const { api } = await boot();
  assert.equal((await api("GET", "/api/state", undefined, "nope")).status, 401);
  assert.equal((await api("GET", "/api/health", undefined, "nope")).status, 200);
});

test("explicit wish: three futures, the verifier catches the cheat, only the honest fix is kept", async () => {
  const { s, api, workspace } = await boot();
  const r = await api("POST", "/api/wishes", {
    goal: "Fix the roast times",
    alternatives: [
      { label: "Swap the rates", commands: ["sed -i 's/stuffed ? 13 : 15/stuffed ? 15 : 13/' src/roast.js"] },
      { label: "Delete the failing tests", commands: ["rm test/roast.test.js"] },
      { label: "Do nothing", commands: ["echo thinking about pie"] },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const wishId = r.json.wishId;
  const wish = await until(() => (s.view().wishes[wishId]?.status === "awaiting_choice" ? s.view().wishes[wishId] : undefined));
  const tls = wish.timelines.map((t) => s.view().timelines[t]);
  const byLabel = Object.fromEntries(tls.map((t) => [t.label, t]));
  assert.equal(byLabel["Swap the rates"].verification!.passed, true);
  assert.equal(byLabel["Delete the failing tests"].verification!.passed, false, "deleting tests must not pass verification");
  assert.deepEqual(wish.ranking!.eligible, [byLabel["Swap the rates"].id], "a no-op future is never eligible");
  assert.ok(byLabel["Swap the rates"].verification!.metrics.ms > 0, "bench metric captured");

  // Board: every agent declared a claim; same-ref overlaps were reported and resolved.
  const overlaps = Object.values(s.view().overlaps);
  assert.ok(overlaps.length >= 2 && overlaps.every((o) => o.status === "resolved"));

  const keep = byLabel["Swap the rates"];
  const diff = await api("GET", `/api/timelines/${keep.id}/diff`);
  assert.equal(diff.json.diffHash, keep.verification!.diffHash);
  assert.match(JSON.stringify(diff.json.files), /stuffed \? 15 : 13/);

  assert.equal((await api("POST", `/api/wishes/${wishId}/choose`, { timelineId: keep.id, diffHash: "0".repeat(64) })).status, 409, "approval bound to exact bytes");
  assert.equal((await api("POST", `/api/wishes/${wishId}/choose`, { timelineId: byLabel["Delete the failing tests"].id, diffHash: byLabel["Delete the failing tests"].verification!.diffHash })).status, 409);
  const ok = await api("POST", `/api/wishes/${wishId}/choose`, { timelineId: keep.id, diffHash: keep.verification!.diffHash });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const done = s.view().wishes[wishId];
  assert.equal(done.status, "fulfilled");
  assert.equal(done.commit!.readBack, "match");
  assert.ok(done.commit!.checkpointId);
  assert.match(readFileSync(join(workspace, "src/roast.js"), "utf8"), /stuffed \? 15 : 13/);
  assert.equal(s.view().memory.picks, 1);
  const v = await api("POST", "/api/ledger/verify");
  assert.equal(v.json.ok, true, v.json.errors?.join("\n"));
});

test("auto wish: strategists collide on the board, diverge, run tool loops, verifier ranks", async () => {
  const calls: any[] = [];
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "gpt-oss:120b-cloud" }] }));
      const j = JSON.parse(body);
      calls.push(j);
      const text = j.messages.map((m: any) => m.content ?? "").join("\n");
      if (!j.tools?.length) {
        const approach = text.includes("collides")
          ? "Replace the ternary with an explicit lookup table of per-pound minutes for stuffed and unstuffed birds"
          : "Swap the per-pound roast rates in roastMinutes so stuffed birds get fifteen minutes";
        return res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify({ approach, paths: ["src/roast.js"] }) } }));
      }
      const toolTurns = j.messages.filter((m: any) => m.role === "tool").length;
      const script = [
        { function: { name: "read_file", arguments: { path: "src/roast.js" } } },
        { function: { name: "replace_in_file", arguments: { path: "src/roast.js", find: "stuffed ? 13 : 15", replace: "stuffed ? 15 : 13" } } },
        { function: { name: "run", arguments: { command: "npm test --silent" } } },
        { function: { name: "finish", arguments: { summary: "Swapped the rates; tests pass." } } },
      ];
      return res.end(JSON.stringify({ message: { role: "assistant", content: "", tool_calls: [script[Math.min(toolTurns, 3)]] } }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as any).port;
  const { s, api } = await boot({ WISHBONE_LLM_URL: `http://127.0.0.1:${port}` });
  delete process.env.WISHBONE_LLM_URL;
  const state = await api("GET", "/api/state");
  assert.equal(state.json.live.llm.available, true);
  assert.equal(state.json.live.llm.model, "gpt-oss:120b-cloud");
  const r = await api("POST", "/api/wishes", { goal: "Make npm test pass", swarmSize: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const wish = await until(() => (s.view().wishes[r.json.wishId]?.status === "awaiting_choice" ? s.view().wishes[r.json.wishId] : undefined));
  const objective = Object.values(s.view().overlaps).find((o) => o.signal === "same-objective");
  assert.ok(objective, "the second strategist's first idea collided");
  assert.match(objective!.resolution ?? "", /diverged|both will run/);
  const revised = Object.values(s.view().claims).find((c) => c.revision === 1);
  assert.match(revised!.objective, /lookup table/);
  const tls = wish.timelines.map((t) => s.view().timelines[t]);
  assert.equal(tls.length, 2);
  for (const t of tls) {
    assert.deepEqual(t.steps.map((x) => x.tool), ["read_file", "replace_in_file", "run", "finish"]);
    assert.equal(t.verification!.passed, true);
  }
  assert.equal(wish.ranking!.eligible.length, 2);
  assert.ok(calls.some((c) => c.tools?.length && c.messages.some((m: any) => m.role === "tool" && m.tool_name === "read_file")), "tool results are sent back in Ollama's format");
  fake.close();
});

test("MCP: two external agents join the board and are told they collide", async () => {
  const { api: _api, s } = await boot();
  const base = `http://127.0.0.1:${s.port}/mcp`;
  const rpc = async (sid: string | null, method: string, params: any = {}) => {
    const r = await fetch(base, { method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { sid: r.headers.get("mcp-session-id"), json: (await r.json()) as any };
  };
  const a = (await rpc(null, "initialize")).sid!;
  const b = (await rpc(null, "initialize")).sid!;
  assert.ok(a && b && a !== b);
  assert.equal((await rpc(a, "tools/list")).json.result.tools.length, 5);
  await rpc(a, "tools/call", { name: "board_join", arguments: { name: "claude-code" } });
  await rpc(b, "tools/call", { name: "board_join", arguments: { name: "codex" } });
  await rpc(a, "tools/call", { name: "board_claim", arguments: { objective: "Refactor the oven planner into dynamic programming", paths: ["src/roast.js"] } });
  const res = await rpc(b, "tools/call", { name: "board_claim", arguments: { objective: "Rewrite oven planner using dynamic programming", paths: ["src/roast.js"] } });
  const out = JSON.parse(res.json.result.content[0].text);
  assert.deepEqual(out.overlaps.map((o: any) => o.signal).sort(), ["same-objective", "same-path"]);
  const agents = Object.values(s.view().agents).filter((x) => x.origin === "external");
  assert.equal(agents.length, 2);
  assert.ok(agents.every((x) => x.id.startsWith("agt_") && x.id !== x.name), "identity is the key, not the name");
});
