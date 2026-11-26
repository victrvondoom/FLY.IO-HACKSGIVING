// Model access. Preference: Ollama Cloud through the Sprites gateway connector (no key in the
// Sprite) > OpenRouter/OpenAI/Anthropic-compatible connectors > direct Ollama Cloud key > local Ollama.
import type { ConnectorInfo, LlmInfo } from "../../shared/types.js";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; name: string; content: string };

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
}

export interface Llm {
  info: LlmInfo;
  chat(messages: ChatMessage[], tools?: ToolSpec[], signal?: AbortSignal): Promise<ChatResult>;
}

type Protocol = "ollama" | "openai";
interface Endpoint {
  protocol: Protocol;
  /** path prefix for OpenAI-compatible APIs, e.g. "/v1" or "/api/v1" (OpenRouter) */
  prefix?: string;
  base: string;
  headers: Record<string, string>;
  provider: string;
  via: LlmInfo["via"];
}

const PREFERRED = ["gpt-oss", "qwen3-coder", "qwen3", "kimi", "deepseek", "glm", "llama", "mistral"];

export function pickModel(models: string[], wanted?: string): string | undefined {
  if (wanted) return wanted;
  for (const p of PREFERRED) {
    const m = models.find((x) => x.toLowerCase().includes(p));
    if (m) return m;
  }
  return models[0];
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

async function postJson(url: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`model call ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function listModels(ep: Endpoint): Promise<string[]> {
  const url = ep.protocol === "ollama" ? `${ep.base}/api/tags` : `${ep.base}${ep.prefix ?? "/v1"}/models`;
  const res = await fetch(url, { headers: ep.headers, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`model list ${res.status}`);
  const j: any = await res.json();
  const items: any[] = j.models ?? j.data ?? [];
  return items.map((m) => m.name ?? m.model ?? m.id).filter(Boolean);
}

class EndpointLlm implements Llm {
  constructor(private ep: Endpoint, public info: LlmInfo) {}

  async chat(messages: ChatMessage[], tools: ToolSpec[] = [], signal?: AbortSignal): Promise<ChatResult> {
    const model = this.info.model!;
    if (this.ep.protocol === "ollama") {
      const j = await postJson(
        `${this.ep.base}/api/chat`,
        {
          model,
          stream: false,
          messages: messages.map((m) =>
            m.role === "tool"
              ? { role: "tool", tool_name: m.name, content: m.content }
              : m.role === "assistant"
                ? { role: "assistant", content: m.content, tool_calls: m.tool_calls?.map((t) => ({ type: "function", function: { name: t.name, arguments: t.arguments } })) }
                : m,
          ),
          tools: tools.map((t) => ({ type: "function", function: t })),
          options: { temperature: 0.4 },
        },
        this.ep.headers,
        signal,
      );
      const msg = j.message ?? {};
      return {
        content: msg.content ?? "",
        toolCalls: (msg.tool_calls ?? []).map((c: any) => ({ name: c.function?.name, arguments: parseArgs(c.function?.arguments) })),
      };
    }
    let callSeq = 0;
    const ids: string[] = [];
    const j = await postJson(
      `${this.ep.base}${this.ep.prefix ?? "/v1"}/chat/completions`,
      {
        model,
        messages: messages.map((m) => {
          if (m.role === "assistant" && m.tool_calls?.length) {
            const calls = m.tool_calls.map((t) => {
              const id = `call_${callSeq++}`;
              ids.push(id);
              return { id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.arguments) } };
            });
            return { role: "assistant", content: m.content || null, tool_calls: calls };
          }
          if (m.role === "tool") return { role: "tool", tool_call_id: ids.shift() ?? "call_x", content: m.content };
          return m;
        }),
        tools: tools.length ? tools.map((t) => ({ type: "function", function: t })) : undefined,
        temperature: 0.4,
      },
      this.ep.headers,
      signal,
    );
    const msg = j.choices?.[0]?.message ?? {};
    return {
      content: msg.content ?? "",
      toolCalls: (msg.tool_calls ?? []).map((c: any) => ({ name: c.function?.name, arguments: parseArgs(c.function?.arguments) })),
    };
  }
}

export function endpointsFrom(connectors: ConnectorInfo[], env = process.env): Endpoint[] {
  const eps: Endpoint[] = [];
  if (env.WISHBONE_LLM_URL) {
    eps.push({ protocol: (env.WISHBONE_LLM_PROTOCOL as Protocol) ?? "ollama", base: env.WISHBONE_LLM_URL.replace(/\/$/, ""), headers: {}, provider: "custom", via: "direct" });
  }
  const gw = (p: string) => connectors.find((c) => c.status === "connected" && c.provider.includes(p) && c.baseUrl);
  const ollama = gw("ollama");
  if (ollama) eps.push({ protocol: "ollama", base: ollama.baseUrl!.replace(/\/$/, ""), headers: {}, provider: "ollama-cloud", via: "sprites-gateway" });
  for (const p of ["openrouter", "openai"]) {
    const c = gw(p);
    if (c) eps.push({ protocol: "openai", base: c.baseUrl!.replace(/\/$/, ""), prefix: p === "openrouter" ? "/api/v1" : "/v1", headers: {}, provider: p, via: "sprites-gateway" });
  }
  if (env.OLLAMA_API_KEY) eps.push({ protocol: "ollama", base: "https://ollama.com", headers: { authorization: `Bearer ${env.OLLAMA_API_KEY}` }, provider: "ollama-cloud", via: "direct" });
  eps.push({ protocol: "ollama", base: (env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, ""), headers: {}, provider: "ollama-local", via: "local" });
  return eps;
}

/** Probe endpoints in preference order; the first one that lists models wins. */
export async function resolveLlm(connectors: ConnectorInfo[], env = process.env): Promise<Llm | null> {
  const reasons: string[] = [];
  for (const ep of endpointsFrom(connectors, env)) {
    try {
      const models = await listModels(ep);
      const model = pickModel(models, env.WISHBONE_MODEL);
      if (!model) {
        reasons.push(`${ep.provider}: no models`);
        continue;
      }
      return new EndpointLlm(ep, { available: true, provider: ep.provider, model, via: ep.via, models: models.slice(0, 40) });
    } catch (e) {
      reasons.push(`${ep.provider} (${ep.via}): ${(e as Error).message}`);
    }
  }
  lastReasons = reasons;
  return null;
}

let lastReasons: string[] = [];
export function noLlmInfo(): LlmInfo {
  return {
    available: false,
    provider: "none",
    via: "none",
    models: [],
    reason: `No model reachable. Connect Ollama Cloud under Sprites > Connectors (or set OLLAMA_API_KEY). Tried: ${lastReasons.join("; ") || "nothing"}`,
  };
}
