// Runtime: where Wishbone lives. On a Fly.io Sprite we use the real management socket
// (/.sprite/api.sock) and the sprite-env CLI. Elsewhere a LocalRuntime emulates checkpoints by
// snapshotting the workspace directory only, and says so in its label.
import { request } from "node:http";
import { existsSync, readdirSync, mkdirSync, cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import type { CheckpointRef } from "../../shared/types.js";

export const SPRITE_SOCKET = "/.sprite/api.sock";

export interface Runtime {
  kind: "sprite" | "local";
  label: string;
  url?: string;
  held(): boolean;
  hold(name: string): Promise<void>;
  release(name: string): Promise<void>;
  checkpoint(comment: string): Promise<CheckpointRef>;
  restore(id: string): Promise<void>;
  /** Read-only mounts of past checkpoints that may contain a longer copy of the ledger. */
  ledgerMirrors(ledgerPath: string): string[];
}

function socketRequest(method: string, path: string, body?: unknown, socketPath = SPRITE_SOCKET): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      { socketPath, method, path, host: "sprite", headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.setTimeout(60_000, () => req.destroy(new Error("sprite socket timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function run(cmd: string, args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

/** Tasks API heartbeat: holds the Sprite awake while any named hold is live. */
class Holds {
  private names = new Set<string>();
  private timer?: NodeJS.Timeout;
  constructor(private beat: (name: string) => Promise<void>, private drop: (name: string) => Promise<void>) {}
  get active() {
    return this.names.size > 0;
  }
  async add(name: string) {
    this.names.add(name);
    await this.beat(name).catch((e) => console.warn("hold failed:", e.message));
    if (!this.timer) {
      this.timer = setInterval(() => {
        for (const n of this.names) this.beat(n).catch(() => undefined);
      }, 60_000);
      this.timer.unref();
    }
  }
  async remove(name: string) {
    if (!this.names.delete(name)) return;
    await this.drop(name).catch(() => undefined);
    if (this.names.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

export class SpriteRuntime implements Runtime {
  kind = "sprite" as const;
  label: string;
  private holds = new Holds(
    async (name) => {
      const r = await socketRequest("PUT", `/v1/tasks/${encodeURIComponent(name)}`, { expire: "5m" });
      if (r.status >= 300) throw new Error(`tasks api ${r.status}: ${r.text}`);
    },
    async (name) => {
      await socketRequest("DELETE", `/v1/tasks/${encodeURIComponent(name)}`);
    },
  );
  constructor(public url?: string) {
    this.label = `Fly.io Sprite ${process.env.SPRITE_NAME ?? hostname()}`;
  }
  held() {
    return this.holds.active;
  }
  hold(name: string) {
    return this.holds.add(`wishbone-${name}`);
  }
  release(name: string) {
    return this.holds.remove(`wishbone-${name}`);
  }
  async checkpoint(comment: string): Promise<CheckpointRef> {
    const out = await run("sprite-env", ["checkpoints", "create", "--comment", comment], 180_000);
    const id = out.match(/\bv\d+\b/g)?.at(-1);
    if (!id) throw new Error(`could not read checkpoint id from: ${out.slice(0, 200)}`);
    return { id, comment, createdAt: new Date().toISOString() };
  }
  async restore(id: string) {
    if (!/^v\d+$/.test(id) && !/^auto-[\w-]+$/.test(id)) throw new Error("invalid checkpoint id");
    await run("sprite-env", ["checkpoints", "restore", id], 180_000);
  }
  ledgerMirrors(ledgerPath: string): string[] {
    const root = "/.sprite/checkpoints";
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .map((d) => join(root, d, ledgerPath))
      .filter((p) => existsSync(p));
  }
}

export class LocalRuntime implements Runtime {
  kind = "local" as const;
  label = "Local runtime (checkpoints emulated as workspace snapshots)";
  private holds = new Holds(async () => undefined, async () => undefined);
  private counter = 0;
  constructor(private workspace: string, private store: string) {
    mkdirSync(store, { recursive: true });
    this.counter = readdirSync(store).filter((d) => /^v\d+$/.test(d)).length;
  }
  held() {
    return this.holds.active;
  }
  hold(name: string) {
    return this.holds.add(name);
  }
  release(name: string) {
    return this.holds.remove(name);
  }
  async checkpoint(comment: string): Promise<CheckpointRef> {
    const id = `v${this.counter++}`;
    cpSync(this.workspace, join(this.store, id), { recursive: true });
    return { id, comment, createdAt: new Date().toISOString() };
  }
  async restore(id: string) {
    const src = join(this.store, id);
    if (!/^v\d+$/.test(id) || !existsSync(src)) throw new Error(`unknown checkpoint ${id}`);
    rmSync(this.workspace, { recursive: true, force: true });
    cpSync(src, this.workspace, { recursive: true });
  }
  ledgerMirrors(): string[] {
    return [];
  }
}

export function detectRuntime(workspace: string, dataDir: string): Runtime {
  if (process.env.WISHBONE_RUNTIME !== "local" && existsSync(SPRITE_SOCKET)) {
    return new SpriteRuntime(process.env.SPRITE_URL);
  }
  return new LocalRuntime(workspace, join(dataDir, "checkpoints"));
}
