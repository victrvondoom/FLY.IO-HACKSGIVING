// Shared contract between the Wishbone server and web UI.
// Every piece of durable state is a projection of the ledger (see reduce.ts).

export type ISO = string;

// ---------------------------------------------------------------- ledger
export interface LedgerEntry<K extends EventKind = EventKind> {
  v: 1;
  seq: number;
  ts: ISO;
  kind: K;
  actor: string; // agent id, "human", or "system"
  data: EventData[K];
  prev: string; // hash of previous entry (64 zeros for genesis)
  hash: string; // sha256 over canonical {v,seq,ts,kind,actor,data,prev}
  sig: string; // ed25519 signature (base64) of `hash` by the actor's key
}

// ---------------------------------------------------------------- domain
export type Temperament = "cautious" | "bold" | "minimal" | "weird-uncle" | "explicit";
export type AgentRole = "conductor" | "strategist" | "verifier" | "judge" | "external";

export interface AgentInfo {
  id: string; // derived from the public key fingerprint, never from role/pid
  role: AgentRole;
  name: string;
  temperament?: Temperament;
  publicKey: string; // base64 SPKI DER
  wishId?: string;
  origin: "swarm" | "external";
  status: "active" | "left";
  joinedAt: ISO;
}

export type ClaimStatus = "active" | "released" | "yielded";
export interface Claim {
  id: string;
  agentId: string;
  wishId?: string;
  objective: string;
  paths: string[];
  resources: string[];
  refs: string[];
  status: ClaimStatus;
  createdAt: ISO;
  updatedAt: ISO;
  revision: number;
}

export type OverlapSignal = "same-objective" | "same-path" | "same-resource" | "same-ref";
export interface Overlap {
  id: string;
  signal: OverlapSignal;
  claimIds: string[];
  agentIds: string[];
  refs: string[];
  similarity: number;
  detail: string;
  status: "open" | "resolved";
  resolution?: string;
  detectedAt: ISO;
  resolvedAt?: ISO;
}

export interface Question {
  id: string;
  agentId: string;
  wishId?: string;
  text: string;
  options: string[];
  status: "open" | "answered";
  answer?: string;
  askedAt: ISO;
  answeredAt?: ISO;
}

export type WishStatus =
  | "planning"
  | "running"
  | "verifying"
  | "awaiting_choice"
  | "committing"
  | "fulfilled"
  | "failed"
  | "abandoned";

export interface Alternative {
  label: string;
  commands: string[];
}

export interface Wish {
  id: string;
  goal: string;
  mode: "auto" | "explicit";
  status: WishStatus;
  verify: string[];
  alternatives: Alternative[];
  engine: string; // e.g. "ollama:gpt-oss:120b via sprites-gateway" or "explicit"
  baseSnapshot?: string;
  timelines: string[];
  agents: string[];
  ranking?: Ranking;
  chosen?: { timelineId: string; diffHash: string; by: string; at: ISO };
  commit?: CommitInfo;
  error?: string;
  createdAt: ISO;
  updatedAt: ISO;
}

export type TimelineStatus =
  | "forked"
  | "running"
  | "completed"
  | "verified"
  | "failed"
  | "kept"
  | "discarded";

export interface TimelineStep {
  idx: number;
  tool: string;
  args: string;
  ok: boolean;
  summary: string;
  durationMs: number;
  at: ISO;
}

export interface CheckResult {
  command: string;
  exitCode: number;
  durationMs: number;
  passed: boolean;
  outputTail: string;
}

export interface DiffStats {
  added: string[];
  modified: string[];
  deleted: string[];
  linesAdded: number;
  linesRemoved: number;
}

export interface Verification {
  passed: boolean;
  checks: CheckResult[];
  metrics: Record<string, number>;
  diff: DiffStats;
  diffHash: string; // sha256 over the exact change set the human approves
  risk: { score: number; flags: string[] };
  verifiedAt: ISO;
}

export interface Timeline {
  id: string;
  wishId: string;
  agentId: string;
  label: string;
  temperament: Temperament;
  approach: string;
  status: TimelineStatus;
  steps: TimelineStep[];
  selfReport?: string;
  verification?: Verification;
  error?: string;
  forkedAt: ISO;
  updatedAt: ISO;
}

export interface Ranking {
  order: string[];
  scores: Record<string, number>;
  features: Record<string, Record<string, number>>;
  weights: Record<string, number>;
  eligible: string[];
  rationale: string;
  at: ISO;
}

export interface CommitInfo {
  timelineId: string;
  checkpointId?: string;
  appliedFiles: number;
  readBack: "match" | "mismatch";
  rolledBack: boolean;
  at: ISO;
}

export interface CheckpointRef {
  id: string;
  comment: string;
  createdAt: ISO;
}

export interface MemoryState {
  weights: Record<string, number>;
  picks: number;
  lessons: { at: ISO; text: string }[];
}

export interface InstanceInfo {
  instanceId: string;
  rootKey: string;
  startedAt: ISO;
  boots: number;
}

// ---------------------------------------------------------------- events
export interface EventData {
  "instance.genesis": { instanceId: string; rootKey: string };
  "instance.booted": { boot: number; runtime: string; version: string };
  "ledger.recovered": { droppedBytes: number; reason: string };
  "ledger.reimported": { from: string; entries: number };
  "agent.joined": AgentInfo;
  "agent.left": { agentId: string; reason: string };
  "claim.declared": Omit<Claim, "status" | "createdAt" | "updatedAt" | "revision">;
  "claim.revised": { claimId: string; objective: string; paths: string[]; reason: string };
  "claim.released": { claimId: string; status: "released" | "yielded"; reason: string };
  "overlap.detected": Omit<Overlap, "status" | "resolvedAt" | "resolution">;
  "overlap.resolved": { overlapId: string; resolution: string };
  "question.asked": Omit<Question, "status" | "answer" | "answeredAt">;
  "question.answered": { questionId: string; answer: string };
  "wish.created": Pick<Wish, "id" | "goal" | "mode" | "verify" | "alternatives" | "engine">;
  "wish.status": { wishId: string; status: WishStatus; note?: string };
  "wish.snapshot": { wishId: string; snapshot: string };
  "timeline.forked": Pick<Timeline, "id" | "wishId" | "agentId" | "label" | "temperament" | "approach">;
  "timeline.step": { timelineId: string; step: TimelineStep };
  "timeline.completed": { timelineId: string; selfReport: string };
  "timeline.failed": { timelineId: string; error: string };
  "timeline.verified": { timelineId: string; verification: Verification };
  "wish.ranked": { wishId: string; ranking: Ranking };
  "wish.chosen": { wishId: string; timelineId: string; diffHash: string; by: string };
  "checkpoint.created": { checkpoint: CheckpointRef; reason: string };
  "checkpoint.restored": { checkpointId: string; reason: string };
  "wish.committed": { wishId: string; commit: CommitInfo };
  "wish.failed": { wishId: string; error: string };
  "memory.learned": { weights: Record<string, number>; lesson: string };
}
export type EventKind = keyof EventData;

// ---------------------------------------------------------------- projection
export interface Projection {
  instance?: InstanceInfo;
  headSeq: number;
  headHash: string;
  agents: Record<string, AgentInfo>;
  claims: Record<string, Claim>;
  overlaps: Record<string, Overlap>;
  questions: Record<string, Question>;
  wishes: Record<string, Wish>;
  timelines: Record<string, Timeline>;
  checkpoints: CheckpointRef[];
  memory: MemoryState;
  notices: { seq: number; at: ISO; text: string }[];
}

// ---------------------------------------------------------------- live (non-ledger) status
export interface ConnectorInfo {
  provider: string;
  name: string;
  status: "connected" | "available" | "direct" | "local";
  source: "sprites-gateway" | "env" | "local";
  baseUrl?: string;
  setupUrl?: string;
}

export interface LlmInfo {
  available: boolean;
  provider: string;
  model?: string;
  via: "sprites-gateway" | "direct" | "local" | "none";
  models: string[];
  reason?: string;
}

export interface RuntimeStatus {
  kind: "sprite" | "local";
  label: string;
  held: boolean;
  workspace: string;
  url?: string;
}

export interface LiveStatus {
  version: string;
  uptimeS: number;
  runtime: RuntimeStatus;
  llm: LlmInfo;
  connectors: ConnectorInfo[];
  suggestions: string[];
  chain: { ok: boolean; entries: number; checkedAt: ISO };
}

export interface Hello {
  projection: Projection;
  live: LiveStatus;
}

export type StreamMessage =
  | { type: "hello"; hello: Hello }
  | { type: "entry"; entry: LedgerEntry }
  | { type: "live"; live: LiveStatus }
  | { type: "output"; timelineId: string; chunk: string };

// ---------------------------------------------------------------- weights
export const FEATURES = ["checks", "metric", "smallDiff", "speed", "safety"] as const;
export type Feature = (typeof FEATURES)[number];
export const DEFAULT_WEIGHTS: Record<Feature, number> = {
  checks: 3,
  metric: 1.5,
  smallDiff: 1,
  speed: 0.5,
  safety: 1.5,
};
