#!/bin/bash
# Runs ON the VM (as root) from /opt/euro. Usage: deploy.sh <git-sha>
# Deploys the given commit, waits for /health, and rolls back to the previous commit if it never turns healthy.
export HOME="${HOME:-/root}"
set -uo pipefail
cd /opt/euro
TARGET="${1:?usage: deploy.sh <sha>}"
PREV="$(git rev-parse --verify -q HEAD 2>/dev/null || true)"

healthy() {
  for _ in $(seq 1 30); do
    docker compose exec -T app wget -qO- http://127.0.0.1:3000/health 2>/dev/null | grep -q '"ok":true' && return 0
    sleep 3
  done
  return 1
}
release() {
  git sparse-checkout set --no-cone '/backend/' '/scripts/' '/Dockerfile' '/docker-compose.yml' '/Caddyfile' '/.dockerignore' >/dev/null 2>&1 || true
  git reset --hard --quiet "$1" || return 1
  docker compose up -d --build 2>&1 | tail -5
  healthy
}

echo "deploying $TARGET (previous: ${PREV:-none})"
if release "$TARGET"; then
  docker image prune -f >/dev/null 2>&1 || true
  echo "DEPLOYED $TARGET"
  exit 0
fi

echo "HEALTH CHECK FAILED for $TARGET"
docker compose logs --tail 40 app || true
if [ -n "$PREV" ] && [ "$PREV" != "$TARGET" ]; then
  echo "rolling back to $PREV"
  if release "$PREV"; then echo "ROLLED BACK to $PREV"; else echo "ROLLBACK ALSO UNHEALTHY"; fi
fi
exit 1
