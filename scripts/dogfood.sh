#!/usr/bin/env bash
# Dogfood gate (CLAUDE.md rule 7): Rampart must pass its own checks.
#
#   scripts/dogfood.sh [--image <ref>] [--proxy-image <ref>] [--seed-trivy-db <dir>] [--keep]
#
# 1. Builds both images for this machine's platform: Rampart and its socket proxy
#    (docker/socket-proxy), or uses --image / --proxy-image.
# 2. Starts a throwaway Docker daemon (docker:dind pinned by digest, label rampart.e2e=1) and runs
#    the recommended compose.yml on it, exactly as shipped (socket proxy, read-only
#    root filesystem, non-root, cap_drop ALL…). The host's daemon only builds the
#    image and runs the dind container; nothing else on it is touched.
# 3. scripts/dogfood-check.mjs uses Rampart's own API to scan both images and
#    evaluate posture. Fails on any fixable critical/high CVE (unless accepted,
#    with an expiry, in scripts/dogfood-allow.json), any secret, or any finding
#    but RP-C002 on socket-proxy.
# 4. Checks the container: tini is PID 1, runs as 1000:1000, the root filesystem
#    is read-only, and `docker compose stop` finishes a clean shutdown in under 10 s.
#
# --seed-trivy-db <dir>  copy an existing Trivy cache (containing db/) into the
#                        data volume instead of downloading it (~1 GB). Rampart
#                        still refreshes it if it is older than TRIVY_DB_UPDATE_HOURS.
# --keep                 leave the dind daemon running for inspection.
#
# Ports (127.0.0.1 only): DOGFOOD_PORT (Rampart, default 3102), DOGFOOD_DIND_PORT
# (the throwaway daemon's API, default 23750).
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
IMAGE=""
PROXY_IMAGE=""
SEED=""
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --proxy-image) PROXY_IMAGE="$2"; shift 2 ;;
    --seed-trivy-db) SEED="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
PORT=${DOGFOOD_PORT:-3102}
DIND_PORT=${DOGFOOD_DIND_PORT:-23750}
DIND_NAME=rp-dogfood-dind
# Runs privileged: pinned by digest (Renovate keeps it current).
# renovate: image
DIND_IMAGE=docker:29.10.1-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679
DIND=tcp://127.0.0.1:$DIND_PORT
URL=http://localhost:$PORT
PROJECT=rampart
DH() { docker -H "$DIND" "$@"; }
DC() { RAMPART_IMAGE="$IMAGE" RAMPART_PROXY_IMAGE="$PROXY_IMAGE" RAMPART_URL="$URL" DOCKER_GID="$DOCKER_GID" docker -H "$DIND" compose -p "$PROJECT" -f "$ROOT/compose.yml" "$@"; }
step() { printf '\n[dogfood] %s\n' "$*"; }
FAILED=0
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; FAILED=1; fi; }

cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    echo "[dogfood] --keep: dind left running (docker -H $DIND …); remove it with: docker rm -f -v $DIND_NAME"
  else
    docker rm -f -v "$DIND_NAME" > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# 1. Images --------------------------------------------------------------------
case "$(uname -m)" in x86_64 | amd64) PLATFORM=linux/amd64 ;; aarch64 | arm64) PLATFORM=linux/arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/apps/api/package.json")
REVISION=$(git -C "$ROOT" rev-parse HEAD 2> /dev/null || echo unknown)
build() { # <tag> <context>
  step "building $1 ($PLATFORM)"
  docker buildx build ${DOGFOOD_BUILDER:+--builder "$DOGFOOD_BUILDER"} --platform "$PLATFORM" --load -t "$1" \
    --build-arg VERSION="$VERSION" --build-arg REVISION="$REVISION" "$2"
}
[ -n "$IMAGE" ] || { IMAGE=rampart:dogfood; build "$IMAGE" "$ROOT"; }
[ -n "$PROXY_IMAGE" ] || { PROXY_IMAGE=rampart-socket-proxy:dogfood; build "$PROXY_IMAGE" "$ROOT/docker/socket-proxy"; }
docker image inspect "$PROXY_IMAGE" > /dev/null
docker image inspect "$IMAGE" > /dev/null
check "image label rampart.self=true" '[ "$(docker image inspect -f "{{index .Config.Labels \"rampart.self\"}}" "$IMAGE")" = true ]'
check "image user is 1000:1000" '[ "$(docker image inspect -f "{{.Config.User}}" "$IMAGE")" = 1000:1000 ]'
check "image has a healthcheck" '[ -n "$(docker image inspect -f "{{if .Config.Healthcheck}}{{.Config.Healthcheck.Test}}{{end}}" "$IMAGE")" ]'

# 2. Throwaway daemon + compose ------------------------------------------------
step "starting a throwaway Docker daemon ($DIND_NAME)"
docker rm -f -v "$DIND_NAME" > /dev/null 2>&1 || true
docker run -d --privileged --name "$DIND_NAME" --label rampart.e2e=1 -e DOCKER_TLS_CERTDIR= \
  -p "127.0.0.1:$DIND_PORT:2375" -p "127.0.0.1:$PORT:3000" "$DIND_IMAGE" > /dev/null
for _ in $(seq 1 60); do DH info > /dev/null 2>&1 && break; sleep 1; done
DH info > /dev/null
docker save "$IMAGE" "$PROXY_IMAGE" | DH load -q > /dev/null
DOCKER_GID=$(docker exec "$DIND_NAME" stat -c %g /var/run/docker.sock)
echo "  daemon up, image loaded, docker.sock group $DOCKER_GID"

step "docker compose up (compose.yml as shipped: $IMAGE, $PROXY_IMAGE)"
if [ -n "$SEED" ]; then
  [ -d "$SEED/db" ] || { echo "--seed-trivy-db: $SEED has no db/ folder" >&2; exit 2; }
  DC create --quiet-pull
  APP=$(DC ps -a -q rampart)
  # As trivy/db/… owned by 1000:1000 (cp -a keeps the archive's owners), like the volume.
  # The archive's root entry becomes trivy/ itself, so no folder is created as root.
  tar -C "$SEED" --owner=1000 --group=1000 --transform 's,^\.,trivy,' -cf - . | DH cp -a - "$APP:/data/"
  echo "  Trivy DB seeded from $SEED"
fi
DC up -d --quiet-pull --wait --wait-timeout 180
APP=$(DC ps -q rampart)

TOKEN=""
for _ in $(seq 1 30); do
  TOKEN=$(DC logs rampart 2> /dev/null | grep -A3 'one-time setup token' | grep -oE '[A-Za-z0-9_-]{32,}' | tail -1 || true)
  [ -n "$TOKEN" ] && break
  sleep 1
done
[ -n "$TOKEN" ] || { echo "no setup token in the logs" >&2; DC logs rampart | tail -40; exit 1; }
DC logs rampart | grep -E '^\S+\s+\| \[(db|api)\]' | sed 's/^/  /' || true

# 3. Container checks ----------------------------------------------------------
step "container"
check "PID 1 is tini" '[ "$(DH exec "$APP" cat /proc/1/comm)" = tini ]'
check "runs as 1000:1000" '[ "$(DH exec "$APP" id -u):$(DH exec "$APP" id -g)" = 1000:1000 ]'
check "root filesystem is read-only" '! DH exec "$APP" touch /app/.write-test 2> /dev/null'
check "/data is writable" 'DH exec "$APP" touch /data/.write-test && DH exec "$APP" rm /data/.write-test'
check "writes reach Docker through the proxy (create + remove a container)" \
  'ID=$(DH exec "$APP" docker create --label rampart.e2e=1 "$PROXY_IMAGE" true) && DH exec "$APP" docker rm "$ID" > /dev/null'
check "the proxy refuses what Rampart doesn't use (GET /secrets → 403)" \
  'DH exec "$APP" node -e "fetch(\"http://socket-proxy:2375/secrets\").then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))"'
PS=$(DH exec "$APP" ps -o pid,ppid,args)
echo "$PS" | sed 's/^/       /'
API_PID=$(echo "$PS" | awk '/node dist\/index.mjs/ && !/tini/ { print $1 }')
check "Next (next-server) runs as a child of the API (pid ${API_PID:-?})" \
  '[ -n "$API_PID" ] && echo "$PS" | awk -v api="$API_PID" '"'"'$2 == api && /next-server/ { found = 1 } END { exit !found }'"'"'

# 4. Rampart's own checks, through its API -----------------------------------
step "Rampart checks itself"
if ! DOGFOOD_SETUP_TOKEN="$TOKEN" node "$ROOT/scripts/dogfood-check.mjs" "$URL"; then FAILED=1; fi

step "backup (as documented in the README)"
BACKUP=$(DH exec "$APP" node dist/backup.mjs 2>&1 || true)
echo "$BACKUP" | sed 's/^/  /'
check "node dist/backup.mjs wrote the database and the auth secret" \
  'echo "$BACKUP" | grep -q "rampart.db" && echo "$BACKUP" | grep -q "auth-secret"'

# 5. Graceful shutdown -----------------------------------------------------------
step "graceful shutdown"
START=$(date +%s%N)
DC stop rampart > /dev/null 2>&1
MS=$(( ($(date +%s%N) - START) / 1000000 ))
check "docker compose stop took ${MS} ms (< 10000)" '[ "$MS" -lt 10000 ]'
check "exit code 0" '[ "$(DH inspect -f "{{.State.ExitCode}}" "$APP")" = 0 ]'
check "logs show a complete shutdown" 'DH logs "$APP" 2>&1 | grep -q "shutdown complete"'
DH logs "$APP" 2>&1 | grep -E '\[(api|web|shutdown)\].*(SIGTERM|shutdown|stopp)' | tail -6 | sed 's/^/  /' || true

echo
if [ "$FAILED" -ne 0 ]; then echo "[dogfood] FAILED"; exit 1; fi
echo "[dogfood] PASSED: $IMAGE passes its own gate"
