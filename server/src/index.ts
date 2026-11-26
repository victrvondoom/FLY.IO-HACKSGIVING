// Wishbone boot: identity -> ledger replay (+ time-travel recovery) -> runtime -> connectors -> HTTP.
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ServerResponse } from "node:http";
import { loadOrCreateRoot } from "./identity.js";
import { Ledger } from "./ledger/ledger.js";
import { reduce, emptyProjection } from "../../shared/reduce.js";
import { Board, HttpError } from "./board.js";
import { detectRuntime, SPRITE_SOCKET } from "./runtime.js";
import { discoverGateway } from "./gateway.js";
import { resolveLlm, noLlmInfo, type Llm } from "./llm.js";
import { Swarm } from "./swarm.js";
import { App } from "./http.js";
import { McpEndpoint } from "./mcp.js";
import { listFiles, detectVerify } from "./timelines.js";
import type { Projection, LiveStatus, ConnectorInfo, StreamMessage } from "../../shared/types.js";

export const VERSION = "0.1.0";
const here = dirname(fileURLToPath(import.meta.url));

export interface Config {
  dataDir: string;
  workspace: string;
  port: number;
  host: string;
  auth: boolean;
  token?: string;
  staticDir?: string;
  seedStarter: boolean;
  discoverEveryMs: number;
}

export function defaultConfig(env = process.env): Config {
  const onSprite = existsSync(SPRITE_SOCKET);
  const dataDir = resolve(env.WISHBONE_DATA ?? (onSprite ? "/home/sprite/.wishbone" : ".wishbone-data"));
  const staticCandidates = [resolve(here, "../../../../web/dist"), resolve(here, "../../web/dist"), resolve("web/dist")];
  return {
    dataDir,
    workspace: resolve(env.WISHBONE_WORKSPACE ?? (onSprite ? "/home/sprite/workspace" : join(dataDir, "workspace"))),
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    auth: env.WISHBONE_AUTH !== "off",
    token: env.WISHBONE_OWNER_TOKEN,
    staticDir: env.WISHBONE_STATIC ?? staticCandidates.find((p) => existsSync(join(p, "index.html"))),
    seedStarter: env.WISHBONE_STARTER !== "off",
    discoverEveryMs: Number(env.WISHBONE_DISCOVER_MS ?? 60_000),
  };
}

function ownerToken(cfg: Config): string {
  if (cfg.token) return cfg.token;
  const p = join(cfg.dataDir, "owner-token");
  if (existsSync(p)) return readFileSync(p, "utf8").trim();
  const t = `wb_${randomBytes(24).toString("base64url")}`;
  writeFileSync(p, t + "\n", { mode: 0o600 });
  return t;
}

export async function start(cfg: Config = defaultConfig()) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const root = loadOrCreateRoot(join(cfg.dataDir, "identity", "root.pem"));
  const ledgerPath = join(cfg.dataDir, "ledger.jsonl");
  const ledger = new Ledger(ledgerPath, root);

  let state: Projection = emptyProjection();
  for (const e of ledger.all) state = reduce(state, e);
  const view = () => state;
  const clients = new Set<ServerResponse>();
  const broadcast = (m: StreamMessage) => {
    const line = `data: ${JSON.stringify(m)}\n\n`;
    for (const c of clients) c.write(line);
  };
  ledger.onAppend((e) => {
    state = reduce(state, e);
    broadcast({ type: "entry", entry: e });
  });

  if (ledger.size === 0) ledger.append("instance.genesis", { instanceId: `wb_${randomUUID().slice(0, 8)}`, rootKey: root.publicKey });
  if (ledger.repairedBytes) ledger.append("ledger.recovered", { droppedBytes: ledger.repairedBytes, reason: "torn final write (unclean stop)" });

  // Workspace (seed the starter project on a brand-new install).
  if (!existsSync(cfg.workspace) || readdirSync(cfg.workspace).length === 0) {
    mkdirSync(cfg.workspace, { recursive: true });
    const starter = [resolve(here, "../../../starter"), resolve(here, "../starter")].find((p) => existsSync(p));
    if (cfg.seedStarter && starter) cpSync(starter, cfg.workspace, { recursive: true });
  }

  const runtime = detectRuntime(cfg.workspace, cfg.dataDir);

  // Time travel: if a Sprite checkpoint restore rolled our ledger back, the abandoned future is
  // still readable in /.sprite/checkpoints/*; re-import any longer copy of our own chain.
  for (const mirror of runtime.ledgerMirrors(ledgerPath)) {
    const n = ledger.reimportFrom(mirror);
    if (n > 0) ledger.append("ledger.reimported", { from: mirror, entries: n });
  }
  ledger.append("instance.booted", { boot: (state.instance?.boots ?? 0) + 1, runtime: runtime.label, version: VERSION });

  // Connectors and model.
  let connectors: ConnectorInfo[] = [];
  let llm: Llm | null = null;
  let gatewayNote = "";
  const discover = async () => {
    const g = await discoverGateway();
    gatewayNote = g.error ?? "";
    connectors = g.connectors;
    if (process.env.OLLAMA_API_KEY) connectors.push({ provider: "ollama-cloud", name: "Ollama Cloud (direct key)", status: "direct", source: "env" });
    llm = await resolveLlm(connectors);
    if (llm && llm.info.via === "local") connectors.push({ provider: "ollama-local", name: `Local Ollama (${llm.info.model})`, status: "local", source: "local" });
    broadcast({ type: "live", live: live() });
  };

  const board = new Board(ledger, view);
  const swarm = new Swarm({
    ledger, board, view, runtime, workspace: cfg.workspace, dataDir: cfg.dataDir, llm: () => llm,
    onOutput: (timelineId, chunk) => broadcast({ type: "output", timelineId, chunk }),
  });
  const mcp = new McpEndpoint(board, swarm, view);
  let chain = { ok: true, entries: 0, checkedAt: new Date().toISOString() };
  const checkChain = () => {
    const r = ledger.verify();
    chain = { ok: r.ok, entries: r.entries, checkedAt: new Date().toISOString() };
    return r;
  };
  checkChain();
  const startedAt = Date.now();

  const suggestions = (): string[] => {
    const out: string[] = [];
    const verify = detectVerify(cfg.workspace);
    if (verify.some((v) => v.startsWith("npm test"))) out.push("Make `npm test` pass without weakening any test");
    if (verify.some((v) => v.includes("bench"))) out.push("Make `npm run bench` faster without changing its answers");
    const files = listFiles(cfg.workspace);
    if (files.some((f) => /readme/i.test(f))) out.push("Rewrite the README so a newcomer can use the project in one minute");
    if (files.length && !files.some((f) => /test/i.test(f))) out.push("Add tests for the main module");
    return out.slice(0, 4);
  };

  const live = (): LiveStatus => ({
    version: VERSION,
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
    runtime: { kind: runtime.kind, label: runtime.label, held: runtime.held(), workspace: cfg.workspace, url: runtime.url },
    llm: llm?.info ?? { ...noLlmInfo(), reason: `${noLlmInfo().reason}${gatewayNote ? ` | ${gatewayNote}` : ""}` },
    connectors,
    suggestions: suggestions(),
    chain,
  });

  // ------------------------------------------------------------------ HTTP
  const token = cfg.auth ? ownerToken(cfg) : null;
  const app = new App(token ? createHash("sha256").update(token).digest("hex") : null, cfg.staticDir);
  app.get("/api/health", () => ({ ok: true, version: VERSION, runtime: runtime.kind }), { open: true });
  app.get("/api/session", () => ({ ok: true }));
  app.get("/api/state", () => ({ projection: state, live: live() }));
  app.stream("/api/stream", (req, res) => {
    if (!app.authorized(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "owner token required" }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(`data: ${JSON.stringify({ type: "hello", hello: { projection: state, live: live() } } satisfies StreamMessage)}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
    req.on("close", () => {
      clearInterval(ping);
      clients.delete(res);
    });
  });
  app.post("/api/wishes", (_r, b) => ({ wishId: swarm.createWish(b ?? {}) }));
  app.post("/api/wishes/:id/choose", async (_r, b, p) => {
    await swarm.choose(p.id, String(b.timelineId ?? ""), String(b.diffHash ?? ""));
    return { ok: true, wish: state.wishes[p.id] };
  });
  app.post("/api/wishes/:id/abandon", (_r, _b, p) => (swarm.abandon(p.id), { ok: true }));
  app.get("/api/timelines/:id/diff", (_r, _b, p) => swarm.diff(p.id));
  app.post("/api/questions/:id/answer", (_r, b, p) => {
    const answer = String(b.answer ?? "").trim();
    if (!answer) throw new HttpError(400, "answer is required");
    board.answer(p.id, answer.slice(0, 2000));
    return { ok: true };
  });
  app.post("/api/ledger/verify", () => {
    const r = checkChain();
    broadcast({ type: "live", live: live() });
    return r;
  });
  app.get("/api/ledger", (_r, _b, _p, url) => {
    const after = Number(url.searchParams.get("after") ?? -1);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 200), 1000);
    return { entries: ledger.all.filter((e) => e.seq > after).slice(0, limit), size: ledger.size };
  });
  app.post("/api/connectors/refresh", async () => (await discover(), live()));
  app.post("/api/checkpoints", async (_r, b) => {
    const cp = await runtime.checkpoint(String(b.comment ?? "manual checkpoint from Wishbone").slice(0, 200));
    ledger.append("checkpoint.created", { checkpoint: cp, reason: "requested by you" }, "human");
    return cp;
  });
  app.get("/api/workspace", () => ({ path: cfg.workspace, files: listFiles(cfg.workspace).slice(0, 500), verify: detectVerify(cfg.workspace) }));
  app.post("/mcp", () => undefined, { raw: (req, res) => void mcp.handle(req, res) });

  const server = app.listen(cfg.port, cfg.host);
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as { port: number }).port;
  void discover();
  const timer = setInterval(() => void discover(), cfg.discoverEveryMs);
  timer.unref();
  const liveTimer = setInterval(() => broadcast({ type: "live", live: live() }), 10_000);
  liveTimer.unref();

  return {
    port,
    token,
    ledger,
    view,
    swarm,
    board,
    runtime,
    discover,
    async close() {
      clearInterval(timer);
      clearInterval(liveTimer);
      for (const c of clients) c.end();
      await new Promise((r) => server.close(() => r(null)));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().then((s) => {
    console.log(`\n  🦴 Wishbone ${VERSION} listening on :${s.port}  (${s.runtime.label})`);
    if (s.token) console.log(`  Owner token: ${s.token}\n  Open: http://localhost:${s.port}/#token=${s.token}\n`);
  });
}
