// Tiny dependency-free HTTP layer: JSON routes, owner-token auth, SSE, static files.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { timingSafeEqual, createHash } from "node:crypto";
import { HttpError } from "./board.js";

export type Handler = (req: IncomingMessage, body: any, params: Record<string, string>, url: URL) => Promise<unknown> | unknown;
interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
  raw?: (req: IncomingMessage, res: ServerResponse, url: URL) => void;
  open?: boolean;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".webp": "image/webp",
};

export class App {
  private routes: Route[] = [];
  constructor(private tokenHash: string | null, private staticDir?: string) {}

  private add(method: string, path: string, handler: Handler, opts: Partial<Route> = {}) {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
    this.routes.push({ method, pattern, keys, handler, ...opts });
  }
  get(p: string, h: Handler, o?: Partial<Route>) { this.add("GET", p, h, o); }
  post(p: string, h: Handler, o?: Partial<Route>) { this.add("POST", p, h, o); }
  stream(p: string, raw: Route["raw"]) { this.add("GET", p, () => undefined, { raw }); }

  authorized(req: IncomingMessage): boolean {
    if (!this.tokenHash) return true;
    const h = req.headers.authorization ?? "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    const a = Buffer.from(createHash("sha256").update(token).digest("hex"));
    const b = Buffer.from(this.tokenHash);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  listen(port: number, host = "0.0.0.0") {
    const server = createServer((req, res) => void this.handle(req, res));
    server.listen(port, host);
    return server;
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://local");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    try {
      if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
        const route = this.routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
        if (!route) throw new HttpError(404, "not found");
        if (!route.open && !this.authorized(req)) throw new HttpError(401, "owner token required");
        const m = url.pathname.match(route.pattern)!;
        const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        if (route.raw) return route.raw(req, res, url);
        const body = req.method === "POST" ? await readJson(req) : undefined;
        const out = await route.handler(req, body, params, url);
        return send(res, 200, out ?? { ok: true });
      }
      return this.serveStatic(url.pathname, res);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return send(res, status, { error: (e as Error).message });
    }
  }

  private serveStatic(pathname: string, res: ServerResponse) {
    if (!this.staticDir || !existsSync(this.staticDir)) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("Wishbone API is running. Build the web UI with `npm run build`.");
    }
    const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
    let file = join(this.staticDir, rel);
    if (!file.startsWith(this.staticDir) || !existsSync(file) || statSync(file).isDirectory()) file = join(this.staticDir, "index.html");
    const ext = extname(file);
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "cache-control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      ...(ext === ".html" ? { "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:" } : {}),
    });
    res.end(readFileSync(file));
  }
}

export function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, "body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}
