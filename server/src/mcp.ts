// MCP (Streamable HTTP, JSON responses) so the coding agents preinstalled on every Sprite
// (Claude Code, Codex, Gemini CLI...) can join the same board as Wishbone's own swarm:
//   claude mcp add --transport http wishbone http://localhost:8080/mcp --header "Authorization: Bearer <token>"
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Board } from "./board.js";
import type { Swarm } from "./swarm.js";
import type { Projection } from "../../shared/types.js";

const TOOLS = [
  { name: "board_join", description: "Join the Wishbone board as an agent. Call once per session before claiming.", inputSchema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } },
  { name: "board_claim", description: "Declare what you are about to work on. Returns any overlaps with other agents.", inputSchema: { type: "object", required: ["objective"], properties: { objective: { type: "string" }, paths: { type: "array", items: { type: "string" } }, resources: { type: "array", items: { type: "string" } }, refs: { type: "array", items: { type: "string" } } } } },
  { name: "board_release", description: "Release one of your claims when done (or yield it to another agent).", inputSchema: { type: "object", required: ["claim_id"], properties: { claim_id: { type: "string" }, yielded: { type: "boolean" }, reason: { type: "string" } } } },
  { name: "board_ask", description: "Ask the human a question; it appears on their board.", inputSchema: { type: "object", required: ["question"], properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } } } } },
  { name: "board_read", description: "Read the board: active claims, open overlaps, open questions.", inputSchema: { type: "object", properties: {} } },
];

export class McpEndpoint {
  private sessions = new Map<string, string>(); // session id -> agent id
  constructor(private board: Board, private swarm: Swarm, private view: () => Projection) {}

  async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: any;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      return this.reply(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => this.dispatch(m, req, res)))).filter(Boolean);
      return this.reply(res, out);
    }
    const out = await this.dispatch(msg, req, res);
    if (!out) {
      res.writeHead(202);
      return res.end();
    }
    return this.reply(res, out);
  }

  private reply(res: ServerResponse, body: unknown) {
    if (!res.headersSent) res.writeHead(200, { "content-type": "application/json", ...(res.getHeader("mcp-session-id") ? {} : {}) });
    res.end(JSON.stringify(body));
  }

  private async dispatch(m: any, req: IncomingMessage, res: ServerResponse): Promise<any> {
    if (m.id === undefined) return null; // notification
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    const session = (req.headers["mcp-session-id"] as string | undefined) ?? "";
    switch (m.method) {
      case "initialize": {
        const sid = randomUUID();
        res.setHeader("mcp-session-id", sid);
        return ok({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "wishbone-board", version: "0.1.0" }, instructions: "Declare work with board_claim before starting; respect overlaps; ask the human with board_ask." });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: TOOLS });
      case "tools/call": {
        try {
          const text = await this.call(session, m.params?.name, m.params?.arguments ?? {});
          return ok({ content: [{ type: "text", text: JSON.stringify(text, null, 2) }] });
        } catch (e) {
          return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
        }
      }
      default:
        return err(-32601, `method not found: ${m.method}`);
    }
  }

  private async call(session: string, name: string, a: any): Promise<unknown> {
    const agent = () => {
      const id = this.sessions.get(session);
      if (!id) throw new Error("call board_join first (and send the Mcp-Session-Id header)");
      return id;
    };
    const v = this.view();
    switch (name) {
      case "board_join": {
        if (!session) throw new Error("missing Mcp-Session-Id header; call initialize first");
        const existing = this.sessions.get(session);
        if (existing) return { agentId: existing };
        const id = this.swarm.spawnAgent("external", String(a.name ?? "external agent").slice(0, 60), undefined, undefined, "external");
        this.sessions.set(session, id);
        return { agentId: id };
      }
      case "board_claim": {
        const { claim, overlaps } = this.board.declare(agent(), { objective: String(a.objective ?? ""), paths: arr(a.paths), resources: arr(a.resources), refs: arr(a.refs) });
        return { claimId: claim.id, overlaps: overlaps.map((o) => ({ signal: o.signal, with: o.agentIds.find((x) => x !== claim.agentId), refs: o.refs, detail: o.detail })) };
      }
      case "board_release": {
        const c = v.claims[String(a.claim_id)];
        if (!c || c.agentId !== agent()) throw new Error("not your claim");
        this.board.release(c.agentId, c.id, a.yielded ? "yielded" : "released", String(a.reason ?? "done"));
        return { ok: true };
      }
      case "board_ask":
        return { questionId: this.board.ask(agent(), String(a.question ?? ""), arr(a.options)) };
      case "board_read":
        return {
          claims: Object.values(v.claims).filter((c) => c.status === "active").map((c) => ({ id: c.id, agent: v.agents[c.agentId]?.name, objective: c.objective, paths: c.paths })),
          overlaps: Object.values(v.overlaps).filter((o) => o.status === "open"),
          questions: Object.values(v.questions).filter((q) => q.status === "open").map((q) => ({ id: q.id, text: q.text })),
        };
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }
}

const arr = (x: unknown) => (Array.isArray(x) ? x.map(String).slice(0, 30) : []);
