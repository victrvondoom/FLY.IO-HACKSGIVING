# WISHBONE — handoff (Fly.io Hacksgiving)

Personal agent swarm on a Fly.io Sprite that *forks the future*: a wish -> 4 strategist agents
(cautious, bold, minimal, weird-uncle) claim approaches on a DIBS-style board (overlaps detected
and resolved) -> each runs in its own forked workspace -> independent verifier -> judge ranks
with weights learned from your picks -> you keep one future (exact diff-hash approval) ->
checkpoint, apply, read-back. Everything is an Ed25519-signed hash-chained ledger entry.
Read `.agent/findings.md` (Sprites/connector API facts) and `.agent/decisions.md` first.

## DONE (committed, 16/16 tests pass: `cd server && npm test`)
- shared/types.ts, shared/reduce.ts — contract + pure reducer used by server AND UI
- server/src/ledger — canonical JSON, hash chain, signatures, torn-write repair, re-import after Sprite restore
- identity.ts (key-derived agent ids), board.ts (claims, same-objective/path/resource/ref overlaps, questions)
- runtime.ts — SpriteRuntime (tasks API heartbeat on /.sprite/api.sock, sprite-env checkpoints) / LocalRuntime
- gateway.ts (GET api.sprites.dev/v1/gateway/list), llm.ts (Ollama via gateway > OpenRouter/OpenAI > OLLAMA_API_KEY > local)
- timelines.ts (fork, exec, change-set hash, diff, apply+read-back, risk, metrics), judge.ts (rank + learn)
- swarm.ts (full pipeline + test-integrity check), http.ts, mcp.ts (POST /mcp board tools), index.ts (boot, API, SSE)
- server/starter — sample workspace with failing tests + slow benchmark
- web: package.json, vite config, index.html, icon, src/store.ts (live SSE + reducer), src/styles.css (design system)

## DONE since
- web UI (main.tsx: wishes, multiverse fork view, approve dialog with diff, board, ledger, machine) built and screenshot-checked
- root package.json "type": "module" (fixes shared/ compiling as CJS)
- README.md, scripts/sprite-deploy.sh (untested: no Sprite access here)

## PENDING
1. (done) UI. Polish ideas: mobile check, light theme, live terminal styling.
   Board, Ledger, Machine). Classes already defined in styles.css. API: see server/src/index.ts routes.
2. Deploy to a real Sprite with scripts/sprite-deploy.sh and verify gateway list + Ollama connector + checkpoints there.
3. (done) README + deploy script.
   `sprite create wishbone` ; copy repo ; `npm ci && npm run build` ;
   `sprite-env services create wishbone --cmd node --args server/dist/server/src/index.js --http-port 8080`
   Then in Fly dashboard: Sprites > Connectors > add Ollama Cloud, grant to sprite.
4. Demo video + submit form before Nov 29 midnight PST.
