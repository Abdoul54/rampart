#!/usr/bin/env bash
# Dogfood gate (CLAUDE.md rule 7): Rampart must pass its own checks, in both
# documented install modes.
#
#   scripts/dogfood.sh [--image <ref>] [--proxy-image <ref>] [--seed-trivy-db <dir>] [--keep]
#
# 1. Builds both images for this machine's platform: Rampart and its socket proxy
#    (docker/socket-proxy), or uses --image / --proxy-image.
# 2. Starts a throwaway Docker daemon (docker:dind pinned by digest, label rampart.e2e=1).
#    The host's daemon only builds the images and runs the dind container; nothing
#    else on it is touched.
#    The proxy image reaches that daemon the way a release does: through a registry.
#    A registry inside dind is its Docker Hub mirror; the image is pushed there and
#    pulled as lo119/rampart-socket-proxy, so it carries the official repository's
#    RepoDigest that Rampart's proxy verification requires (a local tag can't).
# 3. Compose mode: the recommended compose.yml, exactly as shipped (socket proxy,
#    read-only root filesystem, non-root, cap_drop ALL…). Checks both containers'
#    privileges (the proxy drops root at start), HTTPS with the generated certificate
#    from a non-Node client (curl, openssl), then scripts/dogfood-check.mjs uses
#    Rampart's own API to scan both images and evaluate posture: fails on any fixable
#    critical/high CVE (unless accepted, with an expiry, in scripts/dogfood-allow.json),
#    any secret, or any finding but RP-C002 on socket-proxy, which must be exempt
#    (verified) so the built-in strict policy flags nothing. Then backup and a graceful
#    shutdown in under 10 s.
# 4. Quick-try mode: the README's one-line `docker run` with the Docker socket, on a
#    fresh data volume. Same privilege, HTTPS and image checks; posture must report
#    exactly RP-C002, RP-C009, RP-C010, RP-C012 and RP-C018 on rampart, each with the
#    quick-try note: any other finding, or a missing one, fails. Under strict, only
#    RP-C002 on rampart is flagged (quick-try findings are never exempt).
#
# --seed-trivy-db <dir>  copy an existing Trivy cache (containing db/) into the
#                        data volume instead of downloading it (~1 GB). Rampart
#                        still refreshes it if it is older than TRIVY_DB_UPDATE_HOURS.
#                        Quick-try mode reuses compose mode's copy.
# --keep                 leave the dind daemon running for inspection.
#
# Ports (127.0.0.1 only): DOGFOOD_PORT (Rampart's HTTPS, default 3102), DOGFOOD_DIND_PORT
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
# The throwaway daemon's Docker Hub mirror, inside dind (see step 2).
# renovate: image
REGISTRY_IMAGE=registry:3@sha256:29172d09b5bc18e830ee72cb587f969766f6305b479daacab52575e1bbc27469
PROXY_REPO=lo119/rampart-socket-proxy
# A tag that is never published: if the mirror missed, the pull would fail instead
# of fetching something else from Docker Hub.
PROXY_PUBLISHED=$PROXY_REPO:0.0.0-dogfood
DIND=tcp://127.0.0.1:$DIND_PORT
URL=https://localhost:$PORT
PROJECT=rampart
WORK=$(mktemp -d)
CA="$WORK/rampart-ca.pem"
DH() { docker -H "$DIND" "$@"; }
DC() { RAMPART_IMAGE="$IMAGE" RAMPART_PROXY_IMAGE="$PROXY_IMAGE" docker -H "$DIND" compose -p "$PROJECT" -f "$ROOT/compose.yml" "$@"; }
step() { printf '\n[dogfood] %s\n' "$*"; }
FAILED=0
# Checks never pipe a process into `grep -q`: it exits at the first match, the
# writer gets SIGPIPE, and pipefail turns a match into a failure. `grep > /dev/null` reads everything.
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; FAILED=1; fi; }

cleanup() {
  rm -rf "$WORK"
  if [ "$KEEP" -eq 1 ]; then
    echo "[dogfood] --keep: dind left running (docker -H $DIND …); remove it with: docker rm -f -v $DIND_NAME"
  else
    docker rm -f -v "$DIND_NAME" > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# The README's quick-try command, minus the image (a local build here).
QUICK_TRY_ARGS="-d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data"
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/apps/api/package.json")
MINOR=${VERSION%.*}
check "the README documents exactly this quick-try command (docker run $QUICK_TRY_ARGS lo119/rampart:$MINOR)" \
  'grep -qF -- "docker run $QUICK_TRY_ARGS lo119/rampart:$MINOR" "$ROOT/README.md"'

# 1. Images --------------------------------------------------------------------
case "$(uname -m)" in x86_64 | amd64) PLATFORM=linux/amd64 ;; aarch64 | arm64) PLATFORM=linux/arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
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
label() { docker image inspect -f "{{index .Config.Labels \"$2\"}}" "$1"; }
check "image labels rampart.self=true, rampart.component=app / socket-proxy" \
  '[ "$(label "$IMAGE" rampart.self)/$(label "$IMAGE" rampart.component)/$(label "$PROXY_IMAGE" rampart.self)/$(label "$PROXY_IMAGE" rampart.component)" = true/app/true/socket-proxy ]'
check "both images start through drop-privileges (no DOCKER_GID needed)" \
  '[ "$(docker image inspect -f "{{index .Config.Entrypoint 0}} {{index .Config.Entrypoint 1}}" "$IMAGE")" = "/usr/local/bin/drop-privileges 1000:1000" ] && [ "$(docker image inspect -f "{{index .Config.Entrypoint 0}} {{index .Config.Entrypoint 1}}" "$PROXY_IMAGE")" = "/usr/local/bin/drop-privileges 65534:65534" ]'
check "image has a healthcheck" '[ -n "$(docker image inspect -f "{{if .Config.Healthcheck}}{{.Config.Healthcheck.Test}}{{end}}" "$IMAGE")" ]'
check "image exposes 9443 only" '[ "$(docker image inspect -f "{{range \$p, \$_ := .Config.ExposedPorts}}{{\$p}} {{end}}" "$IMAGE")" = "9443/tcp " ]'

# 2. Throwaway daemon ------------------------------------------------------------
step "starting a throwaway Docker daemon ($DIND_NAME)"
docker rm -f -v "$DIND_NAME" > /dev/null 2>&1 || true
docker run -d --privileged --name "$DIND_NAME" --label rampart.e2e=1 -e DOCKER_TLS_CERTDIR= \
  -p "127.0.0.1:$DIND_PORT:2375" -p "127.0.0.1:$PORT:9443" "$DIND_IMAGE" --registry-mirror=http://127.0.0.1:5000 > /dev/null
for _ in $(seq 1 60); do DH info > /dev/null 2>&1 && break; sleep 1; done
DH info > /dev/null
docker save "$IMAGE" "$PROXY_IMAGE" | DH load -q > /dev/null
SOCK_GID=$(docker exec "$DIND_NAME" stat -c %g /var/run/docker.sock)
echo "  daemon up, images loaded, docker.sock group $SOCK_GID (nobody passes it to Rampart)"

# The proxy image through a registry, as users get it (Rampart verifies its RepoDigest).
DH pull -q "$REGISTRY_IMAGE" > /dev/null
DH run -d --name rp-dogfood-registry --label rampart.e2e=1 -p 127.0.0.1:5000:5000 "$REGISTRY_IMAGE" > /dev/null
for _ in $(seq 1 30); do docker exec "$DIND_NAME" wget -q -O /dev/null http://127.0.0.1:5000/v2/ 2> /dev/null && break; sleep 1; done
DH tag "$PROXY_IMAGE" "127.0.0.1:5000/$PROXY_PUBLISHED"
DH push -q "127.0.0.1:5000/$PROXY_PUBLISHED" > /dev/null
PROXY_ID=$(DH image inspect -f '{{.Id}}' "$PROXY_IMAGE")
DH rmi -f "127.0.0.1:5000/$PROXY_PUBLISHED" "$PROXY_IMAGE" > /dev/null
DH pull -q "$PROXY_PUBLISHED" > /dev/null
check "socket-proxy image pulled through the mirror as $PROXY_PUBLISHED (same image, RepoDigest $PROXY_REPO@sha256:…)" \
  '[ "$(DH image inspect -f "{{.Id}}" "$PROXY_PUBLISHED")" = "$PROXY_ID" ] && DH image inspect -f "{{range .RepoDigests}}{{println .}}{{end}}" "$PROXY_PUBLISHED" | grep -E "^(docker.io/)?$PROXY_REPO@sha256:[a-f0-9]{64}\$" > /dev/null'
PROXY_IMAGE=$PROXY_PUBLISHED
# Gone before Rampart starts: posture judges every container on the daemon.
DH rm -f -v rp-dogfood-registry > /dev/null
DH rmi -f "$REGISTRY_IMAGE" > /dev/null

# Shared checks -------------------------------------------------------------------
status() { DH exec "$1" cat "/proc/$2/status"; } # <container> <pid>
field() { awk -v k="$1:" '$1 == k { $1 = ""; sub(/^ /, ""); print }'; }
# <label> <container> <pid> <uid> <groups>: real/effective uid and gid, supplementary groups,
# no capabilities in any set but the (unusable) bounding one, no_new_privs.
# (check evals in its own scope: the strings use these locals, never $1…)
privileges() {
  local who=$1 ctr=$2 pid=$3 id=$4 groups=$5 s
  s=$(status "$ctr" "$pid")
  check "$who: runs as $id:$id, groups [$groups]" '[ "$(echo "$s" | field Uid | awk "{print \$1\":\"\$2}")" = "$id:$id" ] && [ "$(echo "$s" | field Gid | awk "{print \$1\":\"\$2}")" = "$id:$id" ] && [ "$(echo "$s" | field Groups | xargs)" = "$groups" ]'
  check "$who: no capabilities (CapPrm, CapEff, CapInh, CapAmb all 0)" \
    '[ "$(echo "$s" | field CapPrm)$(echo "$s" | field CapEff)$(echo "$s" | field CapInh)$(echo "$s" | field CapAmb)" = "0000000000000000000000000000000000000000000000000000000000000000" ]'
  check "$who: no_new_privs" '[ "$(echo "$s" | field NoNewPrivs)" = 1 ]'
}
setup_token() { # <logs command…>
  local token=""
  for _ in $(seq 1 60); do
    token=$("$@" 2> /dev/null | grep -oE 'setup#token=[A-Za-z0-9_-]{32,}' | tail -1 | cut -d= -f2 || true)
    [ -n "$token" ] && break
    sleep 1
  done
  echo "$token"
}
# HTTPS with the certificate Rampart generated, checked by clients that aren't Node.
https_checks() { # <container>
  local ctr=$1
  DH exec "$ctr" cat /data/certs/self-signed.pem > "$CA"
  check "self-signed certificate generated in /data/certs (key mode 600, folder 700, owned by 1000)" \
    '[ "$(DH exec "$ctr" stat -c "%a %u" /data/certs/self-signed-key.pem /data/certs)" = "$(printf "600 1000\n700 1000")" ]'
  check "curl: TLS to $URL verifies against that certificate (name localhost)" \
    'curl -fsS --cacert "$CA" -o /dev/null "$URL/api/health"'
  check "curl: and fails without it (the certificate is really checked)" \
    '! curl -fsS -o /dev/null "$URL/api/health" 2> /dev/null'
  check "openssl s_client: handshake verifies (TLS 1.2+, hostname localhost)" \
    'echo | openssl s_client -connect "127.0.0.1:$PORT" -servername localhost -verify_hostname localhost -CAfile "$CA" -verify_return_error 2> /dev/null | grep -E "Verify return code: 0 \(ok\)" > /dev/null'
  check "nothing but TLS on 9443 (plain HTTP is refused)" \
    '! curl -fsS -o /dev/null "http://localhost:$PORT/api/health" 2> /dev/null'
}
shutdown_checks() { # <container> <stop command…>
  local c=$1
  shift
  local start ms
  start=$(date +%s%N)
  "$@" > /dev/null 2>&1
  ms=$((($(date +%s%N) - start) / 1000000))
  check "stop took ${ms} ms (< 10000)" '[ "$ms" -lt 10000 ]'
  check "exit code 0" '[ "$(DH inspect -f "{{.State.ExitCode}}" "$c")" = 0 ]'
  check "logs show a complete shutdown" 'DH logs "$c" 2>&1 | grep "shutdown complete" > /dev/null'
}

# 3. Compose mode ------------------------------------------------------------------
step "compose mode: docker compose up (compose.yml as shipped, no environment: $IMAGE, $PROXY_IMAGE)"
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
PROXY=$(DC ps -q socket-proxy)
TOKEN=$(setup_token DC logs rampart)
[ -n "$TOKEN" ] || { echo "no setup link in the logs" >&2; DC logs rampart | tail -40; exit 1; }
DC logs rampart | grep -E '^\S+\s+\| \[(db|api|tls|setup)\]' | sed 's/^/  /' || true

step "compose mode: containers"
check "PID 1 is tini" '[ "$(DH exec "$APP" cat /proc/1/comm)" = tini ]'
# compose.yml sets user: "1000:1000"; Docker adds the groups /etc/group lists for
# uid 1000 (node: 1000 only). Never the socket's group: Rampart has no socket here.
privileges "rampart" "$APP" 1 1000 "1000"
check "rampart: root filesystem is read-only" '! DH exec "$APP" touch /app/.write-test 2> /dev/null'
check "rampart: /data is writable" 'DH exec "$APP" touch /data/.write-test && DH exec "$APP" rm /data/.write-test'
check "socket-proxy: dropped root at start (log line)" 'DC logs socket-proxy | grep "dropping root: running as 65534:65534, with group $SOCK_GID for /var/run/docker.sock" > /dev/null'
privileges "socket-proxy (HAProxy)" "$PROXY" 1 65534 "$SOCK_GID"
check "writes reach Docker through the proxy (create + remove a container)" \
  'ID=$(DH exec "$APP" docker create --label rampart.e2e=1 "$PROXY_IMAGE" true) && DH exec "$APP" docker rm "$ID" > /dev/null'
check "the proxy refuses what Rampart doesn't use (GET /secrets → 403)" \
  'DH exec "$APP" node -e "fetch(\"http://socket-proxy:2375/secrets\").then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))"'
PS=$(DH exec "$APP" ps -o pid,ppid,args)
echo "$PS" | sed 's/^/       /'
API_PID=$(echo "$PS" | awk '/node dist\/index.mjs/ && !/tini/ { print $1 }')
check "Next (next-server) runs as a child of the API (pid ${API_PID:-?})" \
  '[ -n "$API_PID" ] && echo "$PS" | awk -v api="$API_PID" '"'"'$2 == api && /next-server/ { found = 1 } END { exit !found }'"'"''
https_checks "$APP"

step "compose mode: Rampart checks itself"
if ! DOGFOOD_MODE=compose DOGFOOD_SETUP_TOKEN="$TOKEN" NODE_EXTRA_CA_CERTS="$CA" node "$ROOT/scripts/dogfood-check.mjs" "$URL"; then FAILED=1; fi

step "compose mode: backup (as documented in the README)"
BACKUP=$(DH exec "$APP" node dist/backup.mjs 2>&1 || true)
echo "$BACKUP" | sed 's/^/  /'
check "node dist/backup.mjs wrote the database and the auth secret" \
  'echo "$BACKUP" | grep -q "rampart.db" && echo "$BACKUP" | grep -q "auth-secret"'

step "compose mode: graceful shutdown"
shutdown_checks "$APP" DC stop rampart
DH logs "$APP" 2>&1 | grep -E '\[(api|web|shutdown)\].*(SIGTERM|shutdown|stopp)' | tail -6 | sed 's/^/  /' || true
DC down > /dev/null 2>&1 # keeps the volume: quick-try mode copies its Trivy DB

# 4. Quick-try mode ----------------------------------------------------------------
step "quick-try mode: docker run $QUICK_TRY_ARGS $IMAGE"
# The Trivy DB from compose mode, so the scan doesn't download it again. Mounted on
# /data, the new volume is first filled from the image (owned 1000:1000), like the
# real command does.
DH run --rm --entrypoint sh -v "${PROJECT}_rampart-data:/from:ro" -v rampart_data:/data "$IMAGE" \
  -c '[ ! -d /from/trivy ] || cp -a /from/trivy /data/' > /dev/null
# shellcheck disable=SC2086 # the documented arguments, word-split on purpose
DH run $QUICK_TRY_ARGS "$IMAGE" > /dev/null
for _ in $(seq 1 90); do
  [ "$(DH inspect -f '{{.State.Health.Status}}' rampart)" = healthy ] && break
  sleep 2
done
check "healthy (image healthcheck)" '[ "$(DH inspect -f "{{.State.Health.Status}}" rampart)" = healthy ]'
TOKEN=$(setup_token DH logs rampart)
[ -n "$TOKEN" ] || { echo "no setup link in the logs" >&2; DH logs rampart 2>&1 | tail -40; exit 1; }
DH logs rampart 2>&1 | grep -E '^\[(entrypoint|api|tls|setup)\]' | sed 's/^/  /' || true

step "quick-try mode: container"
check "logs say it dropped root, with the socket's group" \
  'DH logs rampart 2>&1 | grep "dropping root: running as 1000:1000, with group $SOCK_GID for /var/run/docker.sock" > /dev/null'
check "PID 1 is tini" '[ "$(DH exec rampart cat /proc/1/comm)" = tini ]'
privileges "rampart (tini)" rampart 1 1000 "$SOCK_GID"
API_PID=$(DH exec rampart ps -o pid,args | awk '/node dist\/index.mjs/ && !/tini/ { print $1 }')
privileges "rampart (API, pid ${API_PID:-?})" rampart "${API_PID:-0}" 1000 "$SOCK_GID"
check "Docker answers 1000 with the socket's group (as the entrypoint sets it up)" \
  'ID=$(DH exec rampart drop-privileges -q 1000:1000 docker create --label rampart.e2e=1 "$IMAGE" true) && DH exec rampart drop-privileges -q 1000:1000 docker rm "$ID" > /dev/null'
check "and refuses 1000 without it (the group is what grants access)" \
  '! DH exec -u 1000:1000 rampart docker ps > /dev/null 2>&1'
https_checks rampart

step "quick-try mode: Rampart checks itself"
if ! DOGFOOD_MODE=quick-try DOGFOOD_SETUP_TOKEN="$TOKEN" NODE_EXTRA_CA_CERTS="$CA" node "$ROOT/scripts/dogfood-check.mjs" "$URL"; then FAILED=1; fi

step "quick-try mode: graceful shutdown"
shutdown_checks rampart DH stop rampart

echo
if [ "$FAILED" -ne 0 ]; then echo "[dogfood] FAILED"; exit 1; fi
echo "[dogfood] PASSED: $IMAGE passes its own gate, with compose and with docker run"
