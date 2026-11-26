// Sprites connector discovery. Inside a Sprite, GET /v1/gateway/list tells us which providers
// are connected (and their gateway base URL) and which could be set up. Credentials never enter
// the Sprite: the gateway authenticates the calling Sprite and attaches the stored key itself.
import type { ConnectorInfo } from "../../shared/types.js";

export const GATEWAY_LIST = process.env.WISHBONE_GATEWAY_LIST ?? "https://api.sprites.dev/v1/gateway/list";

interface RawConnector {
  provider?: string;
  name?: string;
  gateway_base_url?: string;
  base_url?: string;
  setup_url?: string;
  status?: string;
  connected?: boolean;
}

/** Tolerant parser: the list may be an array, or {connected:[...], available:[...]}, or nested. */
export function parseGatewayList(json: unknown): ConnectorInfo[] {
  const out: ConnectorInfo[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, hint?: string) => {
    if (Array.isArray(node)) return node.forEach((n) => visit(n, hint));
    if (!node || typeof node !== "object") return;
    const o = node as RawConnector & Record<string, unknown>;
    if (typeof o.provider === "string" || typeof o.gateway_base_url === "string") {
      const provider = (o.provider ?? o.name ?? "unknown").toString().toLowerCase();
      const baseUrl = o.gateway_base_url ?? o.base_url;
      const connected = !!baseUrl && hint !== "available" && o.connected !== false;
      const key = `${provider}|${baseUrl ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          provider,
          name: (o.name ?? provider).toString(),
          status: connected ? "connected" : "available",
          source: "sprites-gateway",
          baseUrl: baseUrl ?? undefined,
          setupUrl: o.setup_url,
        });
      }
      return;
    }
    for (const [k, v] of Object.entries(o)) visit(v, /avail|setup|missing/i.test(k) ? "available" : /connect/i.test(k) ? "connected" : hint);
  };
  visit(json);
  return out;
}

export async function discoverGateway(timeoutMs = 4000): Promise<{ connectors: ConnectorInfo[]; error?: string }> {
  try {
    const res = await fetch(GATEWAY_LIST, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { connectors: [], error: `gateway list answered ${res.status} (only reachable from inside a Sprite)` };
    return { connectors: parseGatewayList(await res.json()) };
  } catch (e) {
    return { connectors: [], error: `gateway unreachable: ${(e as Error).message}` };
  }
}
