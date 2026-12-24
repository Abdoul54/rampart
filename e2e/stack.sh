#!/usr/bin/env bash
# A throwaway stack for the browser e2e flows: a Docker daemon in a container
# (docker:dind, label rampart.e2e=1), the API (tsx) and the web app (next dev),
# on a fresh data directory, plus a second dind as a remote host for the agent
# (the agents flow enrolls and runs the agent there, as Rampart's dialog says).
# Nothing on the host's own Docker daemon is touched except those dind
# containers and, once, building the agent image (rampart-agent:e2e).
#
# The agent dials Rampart's HTTPS port from a container on its dind, at
# E2E_AGENT_URL (default https://host.docker.internal:<https port>: Docker
# Desktop resolves it). Elsewhere, listen on every interface (E2E_API_HOST=0.0.0.0)
# and set E2E_AGENT_URL=https://<this machine's LAN IP>:<https port>.
# E2E_AGENT=0 leaves the agent host out; E2E_AGENT_IMAGE uses an image you built.
#
#   e2e/stack.sh up      start everything, print the URLs and the setup token
#   e2e/stack.sh down    stop the API and web, remove the dind container and the data
#   e2e/stack.sh status  what's running
#   e2e/stack.sh crash-api  SIGKILL the API's process group (a crash: no
#                        shutdown runs), then start it again on the same data
#   e2e/stack.sh restart-api  stop the API as Docker would (SIGTERM, its
#                        shutdown runs), then start it again on the same data
#
# Each flow expects a fresh stack: run `down` then `up` between flows.
# State (data dir, logs, pids, the values run.mjs reads) lives in e2e/.stack/.
#
# Ports (127.0.0.1): E2E_API_PORT (default 3000), E2E_WEB_PORT (3001), E2E_DIND_PORT (23751),
# E2E_HTTPS_PORT (23443; agents only speak TLS; 0: none), E2E_AGENT_DIND_PORT (23752).
# Scans use e2e/trivy-stand-in.mjs (nothing to download, the same result every
# time); E2E_TRIVY_BIN uses a real Trivy.
# Two stacks at once: a second checkout (git worktree), its own ports, and E2E_NAME for
# its dind containers (default rampart-e2e).
# Pulls inside dind are anonymous; on hosts whose credential helper fails, set
# DOCKER_CONFIG to a folder with an empty config.json.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
STATE="$ROOT/e2e/.stack"
API_PORT=${E2E_API_PORT:-3000}
WEB_PORT=${E2E_WEB_PORT:-3001}
DIND_PORT=${E2E_DIND_PORT:-23751}
NAME=${E2E_NAME:-rampart-e2e}
DIND_NAME=$NAME-dind
# Runs privileged: pinned by digest, like scripts/dogfood.sh.
# renovate: image
DIND_IMAGE=docker:29.10.1-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679
DOCKER_HOST_URL=tcp://127.0.0.1:$DIND_PORT
AGENT=${E2E_AGENT:-1}
HTTPS_PORT=${E2E_HTTPS_PORT:-23443}
AGENT_DIND_PORT=${E2E_AGENT_DIND_PORT:-23752}
AGENT_DIND_NAME=$NAME-agent-dind
AGENT_DOCKER_HOST=tcp://127.0.0.1:$AGENT_DIND_PORT
AGENT_URL=${E2E_AGENT_URL:-https://host.docker.internal:$HTTPS_PORT}
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/apps/api/package.json")
# The name Rampart's dialog gives the agent's image (the release's minor tag).
AGENT_TAG=lo119/rampart-agent:${VERSION%.*}

say() { printf '[e2e] %s\n' "$*"; }
# Bounded: where a closed port drops the connection instead of refusing it, no answer means free.
port_free() { ! timeout 2 bash -c "echo > /dev/tcp/127.0.0.1/$1" 2> /dev/null; }
wait_for() { # <seconds> <command…>
  local n=$1
  shift
  for _ in $(seq 1 "$n"); do "$@" > /dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
# Start a command in its own process group, so `down` stops it and its children.
spawn() { # <name> <command…>
  local name=$1
  shift
  setsid "$@" > "$STATE/$name.log" 2>&1 < /dev/null &
  echo $! > "$STATE/$name.pid"
}
stop() { # <name>
  local pid
  [ -f "$STATE/$1.pid" ] || return 0
  pid=$(cat "$STATE/$1.pid")
  kill -- "-$pid" 2> /dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2> /dev/null || break; sleep 0.5; done
  kill -9 -- "-$pid" 2> /dev/null || true
  rm -f "$STATE/$1.pid"
}

start_api() {
  (
    cd "$ROOT/apps/api"
    [ -z "${E2E_API_HOST:-}" ] || export HOST=$E2E_API_HOST
    NODE_ENV=development PORT=$API_PORT RAMPART_DATA_DIR="$(cat "$STATE/data-dir")" RAMPART_HTTPS_PORT=$HTTPS_PORT \
      TRIVY_BIN="${E2E_TRIVY_BIN:-$ROOT/e2e/trivy-stand-in.mjs}" DOCKER_HOST=$DOCKER_HOST_URL NEXT_INTERNAL_URL=http://127.0.0.1:$WEB_PORT \
      BETTER_AUTH_TRUSTED_ORIGINS="http://localhost:$WEB_PORT,http://127.0.0.1:$WEB_PORT" \
      spawn api pnpm exec tsx src/index.ts
  )
}

crash_api() {
  [ -f "$STATE/api.pid" ] || { echo "no API running (e2e/stack.sh up)" >&2; exit 1; }
  local pid
  pid=$(cat "$STATE/api.pid")
  kill -9 -- "-$pid" 2> /dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2> /dev/null || break; sleep 0.25; done
  api_again "API killed (SIGKILL)"
}

# The API's own node process: the one under this stack's pid that runs src/index.ts.
api_process() {
  local p up
  for p in $(pgrep -f -- '--import .* src/index\.ts'); do
    up=$p
    while [ "${up:-1}" -gt 1 ]; do
      [ "$up" != "$(cat "$STATE/api.pid")" ] || { echo "$p"; return 0; }
      up=$(ps -o ppid= -p "$up" | tr -d ' ')
    done
  done
  return 1
}

restart_api() {
  [ -f "$STATE/api.pid" ] || { echo "no API running (e2e/stack.sh up)" >&2; exit 1; }
  # Only the API itself (pnpm and tsx around it would pass on a second signal), then wait for its shutdown.
  local pid
  pid=$(api_process) || { echo "can't find the API's process" >&2; exit 1; }
  kill "$pid"
  for _ in $(seq 1 60); do kill -0 "$pid" 2> /dev/null || break; sleep 0.25; done
  ! kill -0 "$pid" 2> /dev/null || { echo "the API didn't stop within 15 s" >&2; exit 1; }
  stop api
  api_again "API stopped (SIGTERM)"
}

api_again() { # <what happened to the last one>
  mv "$STATE/api.log" "$STATE/api.before.log"
  wait_for 20 port_free "$API_PORT" || { echo "port $API_PORT still in use" >&2; exit 1; }
  say "$1; starting it again"
  start_api
  wait_for 90 grep -q "listening on" "$STATE/api.log" || { tail -30 "$STATE/api.log" >&2; exit 1; }
  say "API back"
}

down() {
  stop api
  stop web
  docker rm -f -v "$DIND_NAME" "$AGENT_DIND_NAME" > /dev/null 2>&1 || true
  if [ -f "$STATE/data-dir" ]; then rm -rf "$(cat "$STATE/data-dir")"; fi
  rm -rf "$STATE"
  say "stopped; dind containers and data removed"
}

# The agent's remote host: a second dind with the agent image under the name Rampart's dialog shows.
agent_host() {
  local image=${E2E_AGENT_IMAGE:-rampart-agent:e2e}
  if ! docker image inspect "$image" > /dev/null 2>&1; then
    [ -z "${E2E_AGENT_IMAGE:-}" ] || { echo "E2E_AGENT_IMAGE=$image isn't a local image" >&2; exit 1; }
    say "building $image (docker/agent/Dockerfile, once)"
    docker build -q -f "$ROOT/docker/agent/Dockerfile" -t "$image" "$ROOT" > /dev/null
  fi
  say "starting $AGENT_DIND_NAME on $AGENT_DOCKER_HOST (the agent's host), with $image as $AGENT_TAG"
  docker run -d --privileged --name "$AGENT_DIND_NAME" --label rampart.e2e=1 -e DOCKER_TLS_CERTDIR= \
    -p "127.0.0.1:$AGENT_DIND_PORT:2375" "$DIND_IMAGE" > /dev/null
  wait_for 60 docker -H "$AGENT_DOCKER_HOST" info || { echo "the agent's dind didn't start" >&2; exit 1; }
  docker save "$image" | docker -H "$AGENT_DOCKER_HOST" load -q > /dev/null
  docker -H "$AGENT_DOCKER_HOST" tag "$image" "$AGENT_TAG"
}

up() {
  if [ -d "$STATE" ]; then
    echo "e2e/.stack exists: run e2e/stack.sh down first (each flow needs a fresh stack)" >&2
    exit 1
  fi
  local ports=("$API_PORT" "$WEB_PORT" "$DIND_PORT")
  [ "$HTTPS_PORT" = 0 ] || ports+=("$HTTPS_PORT")
  [ "$AGENT" = 0 ] || ports+=("$AGENT_DIND_PORT")
  for p in "${ports[@]}"; do port_free "$p" || { echo "port $p is in use" >&2; exit 1; }; done
  mkdir -p "$STATE"
  # Short, outside the repo: agents' unix sockets live in it (<data>/agents/<id>.sock, at most 100 characters).
  mktemp -d "${TMPDIR:-/tmp}/rampart-e2e.XXXXXX" > "$STATE/data-dir"

  say "starting $DIND_NAME on $DOCKER_HOST_URL"
  docker run -d --privileged --name "$DIND_NAME" --label rampart.e2e=1 -e DOCKER_TLS_CERTDIR= \
    -p "127.0.0.1:$DIND_PORT:2375" "$DIND_IMAGE" > /dev/null
  wait_for 60 docker -H "$DOCKER_HOST_URL" info || { echo "dind didn't start" >&2; exit 1; }
  [ "$AGENT" = 0 ] || agent_host

  say "starting the API on :$API_PORT and the web app on :$WEB_PORT"
  start_api
  (
    cd "$ROOT/apps/web"
    API_INTERNAL_URL=http://127.0.0.1:$API_PORT PORT_API=$API_PORT spawn web pnpm exec next dev --port "$WEB_PORT"
  )
  wait_for 90 grep -q "listening on" "$STATE/api.log" || { tail -30 "$STATE/api.log" >&2; exit 1; }
  wait_for 120 curl -fsS -o /dev/null "http://127.0.0.1:$WEB_PORT/login" || { tail -30 "$STATE/web.log" >&2; exit 1; }
  local token
  token=$(grep -oE 'setup#token=[A-Za-z0-9_-]+' "$STATE/api.log" | tail -1 | cut -d= -f2)
  [ -n "$token" ] || { echo "no setup token in the API log" >&2; exit 1; }

  cat > "$STATE/env" << EOF
E2E_BASE_URL=http://localhost:$WEB_PORT
E2E_TOKEN=$token
E2E_DOCKER_HOST=$DOCKER_HOST_URL
E2E_DATA_DIR=$(cat "$STATE/data-dir")
EOF
  if [ "$AGENT" != 0 ]; then
    printf 'E2E_AGENT_DOCKER_HOST=%s\nE2E_AGENT_URL=%s\n' "$AGENT_DOCKER_HOST" "$AGENT_URL" >> "$STATE/env"
  fi
  say "ready"
  echo "  web (browse here)  http://localhost:$WEB_PORT"
  echo "  API                http://localhost:$API_PORT"
  echo "  Docker (dind)      $DOCKER_HOST_URL"
  [ "$AGENT" = 0 ] || echo "  agent host (dind)  $AGENT_DOCKER_HOST, reaching Rampart at $AGENT_URL"
  echo "  data               $(cat "$STATE/data-dir")"
  echo "  setup token        $token"
  echo "  logs               $STATE/api.log, $STATE/web.log"
  echo "Run a flow: pnpm e2e <flow> (it reads e2e/.stack/env)"
}

status() {
  [ -f "$STATE/env" ] && cat "$STATE/env" || echo "no stack (e2e/stack.sh up)"
  for n in api web; do
    if [ -f "$STATE/$n.pid" ] && kill -0 "$(cat "$STATE/$n.pid")" 2> /dev/null; then echo "$n: running"; else echo "$n: stopped"; fi
  done
  docker ps --filter "name=^$DIND_NAME\$" --format '{{.Names}}: {{.Status}}'
  docker ps --filter "name=^$AGENT_DIND_NAME\$" --format '{{.Names}}: {{.Status}}'
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  status) status ;;
  crash-api) crash_api ;;
  restart-api) restart_api ;;
  *) echo "usage: e2e/stack.sh up|down|status|crash-api|restart-api" >&2; exit 2 ;;
esac
