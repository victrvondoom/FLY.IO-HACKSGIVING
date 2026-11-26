# Findings (research phase)

## DIBS (Agenxy/dibs) — zip did not reach the container; methodology taken from its public page
- One shared board: what each agent is doing (claims), where two overlap (signals like `same-objective`, refs like `issue:1140`), and questions the human must answer.
- Claims are advisory; the board reports, it does not act.
- Encrypted, append-only, hash-chained ledger rebuilds coordination state after crashes (event sourcing).
- Lesson: never mistake something *next to* an agent (PID, role name, receipt) for the agent -> authenticated agent identity.
- Exposed as an MCP server so Claude Code / Codex / Gemini CLI can join the same board.

## Fly.io Sprites (docs.fly.io)
- Connector gateway (inside a Sprite, no Authorization header): `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>`
- Discovery: `GET https://api.sprites.dev/v1/gateway/list` -> connected providers (gateway_base_url, usage_snippet) + available ones (setup_url).
- Ollama Cloud connector forwards Ollama's API (`/api/chat`, `/api/tags`); Ollama is the hackathon's partner.
- Services: `sprite-env services create <name> --cmd node --args ... --http-port 8080` (boot start, crash restart, wake-on-request).
- Tasks (keep awake): `/.sprite/api.sock`, `PUT http://sprite/v1/tasks/<name> {"expire":"5m"}`, DELETE when done. Max 1h.
- Checkpoints: `sprite-env checkpoints create --comment ..`, `list`, `restore vN`; socket `GET /v1/checkpoints`. Restore restarts the env.
  Last five checkpoints are mounted read-only at `/.sprite/checkpoints/vN/` (mirrors `/`).
- REST API (api.sprites.dev, bearer): sprites CRUD, `/exec` (POST, query cmd=), `/fs/read|write`, `/checkpoint`, `/policy/network {rules:[{action,domain}]}`.
- Environment: Ubuntu, Node/Python/Go preinstalled, home `/home/sprite`, URL routes to 8080.

## This container
- Node 22.23, npm 10, Python 3.13, Go 1.24. npm registry reachable; ollama.com, api.sprites.dev NOT reachable.
