// Timelines: each approach runs in its own fork of the workspace. Nothing a timeline does can
// touch the real workspace until the human keeps it; then the exact approved change set is
// applied and read back byte-for-byte.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, unlinkSync, lstatSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonical, sha256 } from "./ledger/canonical.js";
import type { DiffStats } from "../../shared/types.js";

export const IGNORED = new Set([".git", "node_modules", ".venv", "__pycache__", ".wishbone"]);

/** Copy a tree. Uses reflinks where the filesystem supports them (copy-on-write). */
export function forkTree(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(src)) cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  else mkdirSync(dest, { recursive: true });
}

export function listFiles(root: string, dir = root, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (IGNORED.has(name)) continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) listFiles(root, full, out);
    else if (st.isFile()) out.push(relative(root, full).split(sep).join("/"));
  }
  return out;
}

export function fileHash(path: string): string {
  return sha256(readFileSync(path));
}

/** Resolve a workspace-relative path and refuse anything that escapes the root. */
export function safeJoin(root: string, rel: string): string {
  const full = resolve(root, rel);
  const r = resolve(root);
  if (full !== r && !full.startsWith(r + sep)) throw new Error(`path escapes workspace: ${rel}`);
  return full;
}

export interface Change {
  path: string;
  op: "add" | "modify" | "delete";
  hash?: string; // sha256 of the new content
}

export function changeSet(base: string, fork: string): Change[] {
  const a = new Map(listFiles(base).map((p) => [p, fileHash(join(base, p))]));
  const b = new Map(listFiles(fork).map((p) => [p, fileHash(join(fork, p))]));
  const out: Change[] = [];
  for (const [p, h] of b) {
    if (!a.has(p)) out.push({ path: p, op: "add", hash: h });
    else if (a.get(p) !== h) out.push({ path: p, op: "modify", hash: h });
  }
  for (const p of a.keys()) if (!b.has(p)) out.push({ path: p, op: "delete" });
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/** The hash the human approves: it binds the exact files and bytes that will be applied. */
export function changeSetHash(changes: Change[]): string {
  return sha256(canonical(changes.map((c) => ({ path: c.path, op: c.op, hash: c.hash ?? null }))));
}

function readText(path: string): string[] {
  if (!existsSync(path)) return [];
  const buf = readFileSync(path);
  if (buf.includes(0)) return ["<binary>"];
  return buf.toString("utf8").split("\n");
}

/** Longest-common-subsequence line diff (bounded); returns hunks of ' ', '+', '-' lines. */
export function lineDiff(a: string[], b: string[]): { op: " " | "+" | "-"; text: string }[] {
  if (a.length * b.length > 4_000_000) {
    return [...a.map((t) => ({ op: "-" as const, text: t })), ...b.map((t) => ({ op: "+" as const, text: t }))];
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { op: " " | "+" | "-"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: " ", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "-", text: a[i++] });
    else out.push({ op: "+", text: b[j++] });
  }
  while (i < n) out.push({ op: "-", text: a[i++] });
  while (j < m) out.push({ op: "+", text: b[j++] });
  return out;
}

export function diffStats(base: string, fork: string, changes: Change[]): DiffStats {
  const stats: DiffStats = { added: [], modified: [], deleted: [], linesAdded: 0, linesRemoved: 0 };
  for (const c of changes) {
    (c.op === "add" ? stats.added : c.op === "modify" ? stats.modified : stats.deleted).push(c.path);
    for (const l of lineDiff(readText(join(base, c.path)), readText(join(fork, c.path)))) {
      if (l.op === "+") stats.linesAdded++;
      if (l.op === "-") stats.linesRemoved++;
    }
  }
  return stats;
}

/** Unified-ish diff for the UI, with 3 lines of context. */
export function renderDiff(base: string, fork: string, changes: Change[], maxLines = 4000): { path: string; op: string; lines: { op: string; text: string }[] }[] {
  let budget = maxLines;
  return changes.map((c) => {
    const all = lineDiff(readText(join(base, c.path)), readText(join(fork, c.path)));
    const keep = new Array(all.length).fill(false);
    all.forEach((l, i) => {
      if (l.op !== " ") for (let k = Math.max(0, i - 3); k <= Math.min(all.length - 1, i + 3); k++) keep[k] = true;
    });
    const lines: { op: string; text: string }[] = [];
    let gap = false;
    all.forEach((l, i) => {
      if (budget <= 0) return;
      if (keep[i]) {
        if (gap) lines.push({ op: "@", text: "…" });
        gap = false;
        lines.push(l);
        budget--;
      } else gap = true;
    });
    return { path: c.path, op: c.op, lines };
  });
}

/** Apply an approved change set from a fork into the real workspace, then read it back. */
export function applyChanges(fork: string, target: string, changes: Change[]): { applied: number; readBack: "match" | "mismatch"; mismatches: string[] } {
  for (const c of changes) {
    const dest = safeJoin(target, c.path);
    if (c.op === "delete") {
      if (existsSync(dest)) unlinkSync(dest);
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(safeJoin(fork, c.path)));
  }
  const mismatches: string[] = [];
  for (const c of changes) {
    const dest = join(target, c.path);
    if (c.op === "delete" ? existsSync(dest) : !existsSync(dest) || fileHash(dest) !== c.hash) mismatches.push(c.path);
  }
  return { applied: changes.length, readBack: mismatches.length ? "mismatch" : "match", mismatches };
}

// ------------------------------------------------------------------ command execution

const RISKY: [RegExp, string, number][] = [
  [/\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)/i, "deletes outside the workspace", 0.9],
  [/\bsudo\b/, "uses sudo", 0.4],
  [/curl[^|]*\|\s*(ba)?sh/, "pipes a download into a shell", 0.6],
  [/chmod\s+-?R?\s*777/, "makes files world-writable", 0.3],
  [/\bgit\s+push\b/, "pushes to a remote", 0.5],
  [/\b(shutdown|reboot|mkfs|dd\s+if=)/, "touches the machine itself", 0.9],
  [/api\.sprites\.dev/, "calls the Sprites gateway from a speculative timeline", 0.7],
];

export function assessRisk(commands: string[]): { score: number; flags: string[] } {
  const flags = new Set<string>();
  let score = 0;
  for (const cmd of commands)
    for (const [re, flag, weight] of RISKY)
      if (re.test(cmd)) {
        flags.add(flag);
        score = Math.max(score, weight);
      }
  return { score, flags: [...flags] };
}

export interface ExecResult {
  exitCode: number;
  output: string;
  durationMs: number;
  timedOut: boolean;
}

/**
 * Run a shell command inside a fork. The environment is scrubbed of anything secret-looking.
 * Connector credentials never live in the Sprite at all, and commands that call the gateway are
 * flagged as risky by assessRisk(), which the judge penalises.
 */
export function execIn(cwd: string, command: string, opts: { timeoutMs?: number; onOutput?: (chunk: string) => void } = {}): Promise<ExecResult> {
  const started = Date.now();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i.test(k)) continue;
    env[k] = v;
  }
  env.WISHBONE_TIMELINE = "1";
  env.NO_PROXY = env.NO_PROXY ?? "";
  env.CI = "1";
  return new Promise((resolveP) => {
    const child = spawn("bash", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    const cap = 200_000;
    const onData = (b: Buffer) => {
      const s = b.toString("utf8");
      if (output.length < cap) output += s;
      opts.onOutput?.(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, opts.timeoutMs ?? 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveP({ exitCode: timedOut ? 124 : (code ?? 1), output, durationMs: Date.now() - started, timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveP({ exitCode: 127, output: String(err), durationMs: Date.now() - started, timedOut });
    });
  });
}

export function tail(text: string, lines = 30, chars = 4000): string {
  const t = text.split("\n").slice(-lines).join("\n");
  return t.length > chars ? t.slice(-chars) : t;
}

/** Metrics are lines like `WISHBONE_METRIC ms=12.5` printed by verification commands. */
export function parseMetrics(output: string): Record<string, number> {
  const m: Record<string, number> = {};
  for (const line of output.split("\n")) {
    const match = line.match(/WISHBONE_METRIC\s+([A-Za-z_][\w.-]*)\s*=\s*(-?[\d.]+(?:e-?\d+)?)/);
    if (match) m[match[1]] = Number(match[2]);
  }
  return m;
}

export function detectVerify(workspace: string): string[] {
  const pkg = join(workspace, "package.json");
  if (existsSync(pkg)) {
    try {
      const scripts = JSON.parse(readFileSync(pkg, "utf8")).scripts ?? {};
      const cmds: string[] = [];
      if (scripts.test) cmds.push("npm test --silent");
      if (scripts.bench) cmds.push("npm run bench --silent");
      if (cmds.length) return cmds;
    } catch {
      /* fall through */
    }
  }
  if (existsSync(join(workspace, "pyproject.toml")) || existsSync(join(workspace, "pytest.ini"))) return ["python3 -m pytest -q"];
  if (existsSync(join(workspace, "go.mod"))) return ["go test ./..."];
  if (existsSync(join(workspace, "Makefile"))) return ["make test"];
  return [];
}

export function treeSize(root: string): number {
  return listFiles(root).reduce((n, p) => n + statSync(join(root, p)).size, 0);
}
