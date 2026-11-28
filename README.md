# Wishbone: fork the future 🦴

A personal agent swarm that lives on a [Fly.io Sprite](https://fly.io/sprites) (built for Hacksgiving 2026).

Make a wish ("make my tests pass", "make the build faster"). Four agents (Aunt Prudence the cautious,
Cousin Blaze the bold, Grandpa Spare the minimal, and **the Weird Uncle**) each claim a different approach on a
shared board that reports collisions (DIBS methodology), so they diverge instead of duplicating.
Every approach runs in its own fork of your workspace. An independent verifier re-runs your checks
(and catches cheats like deleting tests), a judge ranks the futures on evidence with weights learned
from your past picks, and you keep one. Wishbone takes a Sprite checkpoint, applies exactly the bytes
you approved, and reads them back.

- **Sprite-native**: runs as a Sprite service on port 8080 (wake on request), holds the Sprite awake with the
  Tasks API only while a wish runs, checkpoints before every change, and recovers its ledger after a restore
  from the read-only checkpoint mounts.
- **Connector**: the agents think with Ollama Cloud through the Sprites gateway (discovered via
  `/v1/gateway/list`); the key never enters the Sprite. OpenRouter/OpenAI connectors also work.
- **Trust**: every event is Ed25519-signed and hash-chained; agent identity is the key, not the name.
- **MCP**: Claude Code / Codex on the Sprite can join the same board at `/mcp`.

## Run
```bash
npm install && npm run build && npm start   # prints the owner token + link
```
Deploy: `scripts/sprite-deploy.sh wishbone`. Tests: `npm test` (16 passing).
Without a model, use "I write the alternatives" mode (you give shell commands per future).
