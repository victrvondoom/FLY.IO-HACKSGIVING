// Append-only, hash-chained, signed event ledger (DIBS-style event sourcing).
// The board, wishes, timelines and memory are all rebuilt from this file on boot.
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, mkdirSync, truncateSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { canonical, sha256 } from "./canonical.js";
import { verifySignature, type Identity } from "../identity.js";
import { GENESIS_PREV } from "../../../shared/reduce.js";
import type { LedgerEntry, EventKind, EventData, AgentInfo } from "../../../shared/types.js";

export function entryHash(e: Omit<LedgerEntry, "hash" | "sig">): string {
  return sha256(canonical({ v: e.v, seq: e.seq, ts: e.ts, kind: e.kind, actor: e.actor, data: e.data, prev: e.prev }));
}

export interface VerifyReport {
  ok: boolean;
  entries: number;
  head: string;
  errors: string[];
}

/** Verify hash links and signatures. Agents' keys come from agent.joined entries (root-signed). */
export function verifyChain(entries: LedgerEntry[], rootKey?: string): VerifyReport {
  const errors: string[] = [];
  const keys = new Map<string, string>();
  let prev = GENESIS_PREV;
  let root = rootKey;
  entries.forEach((e, i) => {
    if (e.seq !== i) errors.push(`#${i}: seq ${e.seq} out of order`);
    if (e.prev !== prev) errors.push(`#${i}: prev link broken`);
    const h = entryHash(e);
    if (h !== e.hash) errors.push(`#${i}: hash mismatch (content altered)`);
    if (e.kind === "instance.genesis") {
      const g = e.data as EventData["instance.genesis"];
      if (!root) root = g.rootKey;
      else if (root !== g.rootKey) errors.push(`#${i}: genesis root key differs from instance key`);
    }
    const signer = e.actor === "system" || e.actor === "human" ? root : keys.get(e.actor);
    if (!signer) errors.push(`#${i}: unknown actor ${e.actor}`);
    else if (!verifySignature(signer, e.hash, e.sig)) errors.push(`#${i}: bad signature for ${e.actor}`);
    if (e.kind === "agent.joined") {
      const a = e.data as AgentInfo;
      keys.set(a.id, a.publicKey);
    }
    prev = e.hash;
  });
  return { ok: errors.length === 0, entries: entries.length, head: prev, errors: errors.slice(0, 50) };
}

/** Parse a ledger file, tolerating a torn final line from a crash. */
export function readLedgerFile(path: string): { entries: LedgerEntry[]; validBytes: number; totalBytes: number } {
  if (!existsSync(path)) return { entries: [], validBytes: 0, totalBytes: 0 };
  const buf = readFileSync(path, "utf8");
  const entries: LedgerEntry[] = [];
  let offset = 0;
  let validBytes = 0;
  let prev = GENESIS_PREV;
  for (const line of buf.split("\n")) {
    const lineBytes = Buffer.byteLength(line) + 1;
    if (line.trim() === "") {
      offset += lineBytes;
      continue;
    }
    let e: LedgerEntry;
    try {
      e = JSON.parse(line);
    } catch {
      break;
    }
    if (e.prev !== prev || entryHash(e) !== e.hash || e.seq !== entries.length) break;
    entries.push(e);
    prev = e.hash;
    offset += lineBytes;
    validBytes = Math.min(offset, Buffer.byteLength(buf));
  }
  return { entries, validBytes, totalBytes: Buffer.byteLength(buf) };
}

type Listener = (e: LedgerEntry) => void;

export class Ledger {
  private entries: LedgerEntry[] = [];
  private listeners = new Set<Listener>();
  private signers = new Map<string, Identity>();
  repairedBytes = 0;

  constructor(private path: string, private root: Identity) {
    mkdirSync(dirname(path), { recursive: true });
    const { entries, validBytes, totalBytes } = readLedgerFile(path);
    if (validBytes < totalBytes) {
      truncateSync(path, validBytes);
      this.repairedBytes = totalBytes - validBytes;
    }
    this.entries = entries;
    this.signers.set("system", root);
    this.signers.set("human", root);
  }

  get all(): readonly LedgerEntry[] {
    return this.entries;
  }
  get head(): string {
    return this.entries.at(-1)?.hash ?? GENESIS_PREV;
  }
  get size(): number {
    return this.entries.length;
  }

  registerSigner(identity: Identity): void {
    this.signers.set(identity.id, identity);
  }

  onAppend(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  append<K extends EventKind>(kind: K, data: EventData[K], actor = "system"): LedgerEntry<K> {
    const signer = this.signers.get(actor);
    if (!signer) throw new Error(`ledger: no signing key for actor ${actor}`);
    const base = { v: 1 as const, seq: this.entries.length, ts: new Date().toISOString(), kind, actor, data, prev: this.head };
    const hash = entryHash(base as Omit<LedgerEntry, "hash" | "sig">);
    const entry = { ...base, hash, sig: signer.sign(hash) } as LedgerEntry<K>;
    this.writeLine(JSON.stringify(entry));
    this.entries.push(entry as LedgerEntry);
    for (const fn of this.listeners) {
      try {
        fn(entry as LedgerEntry);
      } catch (err) {
        console.error("ledger listener failed", err);
      }
    }
    return entry;
  }

  /**
   * Re-import a longer copy of this same chain (e.g. read from a Sprite checkpoint mount after a
   * restore rolled our file back). Only entries that extend our exact head are accepted.
   */
  reimportFrom(otherPath: string): number {
    const { entries } = readLedgerFile(otherPath);
    if (entries.length <= this.entries.length) return 0;
    const ours = this.entries.at(-1);
    if (ours && entries[ours.seq]?.hash !== ours.hash) return 0;
    const extra = entries.slice(this.entries.length);
    if (verifyChain(entries).errors.length > 0) return 0;
    for (const e of extra) {
      this.writeLine(JSON.stringify(e));
      this.entries.push(e);
      for (const fn of this.listeners) fn(e);
    }
    return extra.length;
  }

  verify(): VerifyReport {
    return verifyChain(this.entries, this.root.publicKey);
  }

  fileSize(): number {
    return existsSync(this.path) ? statSync(this.path).size : 0;
  }

  private writeLine(line: string): void {
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, line + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
