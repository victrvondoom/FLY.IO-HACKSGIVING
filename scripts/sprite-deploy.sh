#!/usr/bin/env bash
# Deploy Wishbone to a Fly.io Sprite. Run from your laptop with the `sprite` CLI logged in.
set -euo pipefail
NAME="${1:-wishbone}"
sprite create "$NAME" 2>/dev/null || true
tar --exclude=node_modules --exclude=dist --exclude=.git -czf /tmp/wishbone.tgz .
sprite exec -s "$NAME" -- mkdir -p /home/sprite/wishbone
sprite exec -s "$NAME" -- bash -c "cat > /tmp/wishbone.tgz" < /tmp/wishbone.tgz
sprite exec -s "$NAME" -- bash -c "cd /home/sprite/wishbone && tar -xzf /tmp/wishbone.tgz && npm ci && npm run build"
sprite exec -s "$NAME" -- sprite-env services create wishbone --cmd node \
  --args /home/sprite/wishbone/server/dist/server/src/index.js --dir /home/sprite/wishbone --http-port 8080 || \
  sprite exec -s "$NAME" -- sprite-env services restart wishbone
echo "Owner token:"; sprite exec -s "$NAME" -- cat /home/sprite/.wishbone/owner-token
sprite info -s "$NAME" | grep -i url || true
echo "Now: Fly dashboard > Sprites > Connectors > add Ollama Cloud, grant access to sprite '$NAME'."
