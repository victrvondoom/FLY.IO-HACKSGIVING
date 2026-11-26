# Decisions

Product: **WISHBONE** — a personal agent swarm that lives on a Sprite and *forks the future*.
You make a wish; a swarm of strategist agents (cautious, bold, minimal, weird-uncle) each claim a
distinct approach on a DIBS-style board (overlaps detected + resolved), every approach runs in its own
forked timeline of the workspace, an independent verifier re-runs the checks (never trusting the agent's
self-report), a judge ranks timelines with weights learned from your past picks, and you "pull the
wishbone" to keep one future. Commit = checkpoint -> apply -> read-back hash verification -> rollback on mismatch.
Every step is an Ed25519-signed, hash-chained ledger entry; state is a projection of the ledger.

- Stack: TypeScript end to end. Server: Node >=22, zero runtime deps (node:http, crypto, child_process).
  Web: React + Vite, hand-authored CSS design system. Shared: types + pure reducer used by server and UI.
- LLM: Ollama via Sprites gateway (auto-discovered) > direct Ollama Cloud (OLLAMA_API_KEY) > local Ollama.
  No model -> "explicit" mode only (you write the alternatives); UI says so. No fake output.
- Runtime: SpriteRuntime when /.sprite/api.sock exists, else LocalRuntime (emulated checkpoints of the workspace, labelled).
- Board exposed over MCP (JSON-RPC, POST /mcp) so preinstalled Claude Code/Codex on the Sprite can join.
- Auth: owner token (generated on first boot, printed to logs) required for /api and /mcp.
