#!/usr/bin/env bash
# The API through a real agent tunnel to a real Docker Engine
# (src/**/*.docker.test.ts): starts a throwaway docker:dind (label
# rampart.test=api) on a random loopback port, runs the suite against it, and
# removes it. Nothing on the host's own daemon is touched except that one
# container. Pulls alpine inside dind (network) and needs the docker CLI with
# the compose plugin on PATH (stacks run `docker compose`).
#
#   pnpm --filter @rampart/api test:docker
set -euo pipefail

cd "$(dirname "$0")/.."
# Runs privileged: pinned by digest, the same as packages/tunnel/scripts/test-docker.sh.
# renovate: image
DIND_IMAGE=docker:29.10.1-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679
NAME="rampart-api-test-$$"

cleanup() { docker rm -f -v "$NAME" > /dev/null 2>&1 || true; }
trap cleanup EXIT

docker compose version > /dev/null || { echo "the docker CLI's compose plugin is required" >&2; exit 1; }
docker run -d --privileged --name "$NAME" --label rampart.test=api -e DOCKER_TLS_CERTDIR= \
  -p 127.0.0.1::2375 "$DIND_IMAGE" > /dev/null
PORT=$(docker port "$NAME" 2375/tcp | head -n 1 | sed 's/.*://')
HOST="tcp://127.0.0.1:$PORT"
for _ in $(seq 1 60); do
  docker -H "$HOST" info > /dev/null 2>&1 && break
  sleep 1
done
docker -H "$HOST" info > /dev/null || { echo "dind didn't start" >&2; exit 1; }

RAMPART_API_TEST_DOCKER="$HOST" pnpm exec vitest run --config vitest.docker.config.ts "$@"
