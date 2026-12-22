#!/usr/bin/env bash
# Dogfood gate (CLAUDE.md rule 7): Rampart must pass its own checks, in both
# documented install modes.
#
#   scripts/dogfood.sh [--image <ref>] [--proxy-image <ref>] [--agent-image <ref>] [--seed-trivy-db <dir>] [--keep]
#
# 1. Builds the three images for this machine's platform: Rampart, its socket proxy
#    (docker/socket-proxy) and its agent (docker/agent), or uses --image /
#    --proxy-image / --agent-image.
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
#    Agent: a second throwaway daemon (the remote host) on a network shared with the
#    first, its own registry mirror (the agent image arrives as lo119/rampart-agent,
#    with that RepoDigest). Rampart adds an agent environment; the agent enrolls with
#    the env file (the token is single use), then runs in full mode with
#    compose.agent.yml as shipped and in read-only mode with the documented
#    `docker run`. Each time: root dropped (socket's group, no capabilities,
#    no_new_privs), read-only root filesystem, nothing listening, healthy, and
#    scripts/dogfood-agent.mjs checks it through Rampart's API: connected with that
#    mode, its image scanned through the tunnel (full mode; same CVE/secret gate,
#    allow-list name "rampart-agent"), posture exactly RP-C002 on the agent, exempt
#    because Rampart verified it, strict flagging nothing. Read-only: a restart
#    Rampart asks for is refused by the agent, which logs the refusal.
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
# (the throwaway daemon's API, default 23750), DOGFOOD_DIND2_PORT (the agent's daemon, default 23751).
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
IMAGE=""
PROXY_IMAGE=""
AGENT_IMAGE=""
SEED=""
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --proxy-image) PROXY_IMAGE="$2"; shift 2 ;;
    --agent-image) AGENT_IMAGE="$2"; shift 2 ;;
    --seed-trivy-db) SEED="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
PORT=${DOGFOOD_PORT:-3102}
DIND_PORT=${DOGFOOD_DIND_PORT:-23750}
DIND_NAME=rp-dogfood-dind
DIND2_PORT=${DOGFOOD_DIND2_PORT:-23751}
DIND2_NAME=rp-dogfood-dind2
NET=rp-dogfood-net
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
AGENT_REPO=lo119/rampart-agent
AGENT_PUBLISHED=$AGENT_REPO:0.0.0-dogfood
DIND=tcp://127.0.0.1:$DIND_PORT
DIND2=tcp://127.0.0.1:$DIND2_PORT
URL=https://localhost:$PORT
PROJECT=rampart
WORK=$(mktemp -d)
CA="$WORK/rampart-ca.pem"
DH() { docker -H "$DIND" "$@"; }
DH2() { docker -H "$DIND2" "$@"; }
DCA() { RAMPART_AGENT_IMAGE="$AGENT_PUBLISHED" docker -H "$DIND2" compose -f "$ROOT/compose.agent.yml" "$@"; }
DC() { RAMPART_IMAGE="$IMAGE" RAMPART_PROXY_IMAGE="$PROXY_IMAGE" docker -H "$DIND" compose -p "$PROJECT" -f "$ROOT/compose.yml" "$@"; }
step() { printf '\n[dogfood] %s\n' "$*"; }
FAILED=0
# Checks never pipe a process into `grep -q`: it exits at the first match, the
# writer gets SIGPIPE, and pipefail turns a match into a failure. `grep > /dev/null` reads everything.
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; FAILED=1; fi; }

cleanup() {
  rm -rf "$WORK"
  if [ "$KEEP" -eq 1 ]; then
    echo "[dogfood] --keep: dind left running (docker -H $DIND …, docker -H $DIND2 …); remove them with: docker rm -f -v $DIND_NAME $DIND2_NAME && docker network rm $NET"
  else
    docker rm -f -v "$DIND_NAME" "$DIND2_NAME" > /dev/null 2>&1 || true
    docker network rm "$NET" > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# The README's quick-try command, minus the image (a local build here).
QUICK_TRY_ARGS="-d --name rampart --restart=always -p 9443:9443 -v /var/run/docker.sock:/var/run/docker.sock -v rampart_data:/data"
VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/apps/api/package.json")
MINOR=${VERSION%.*}
check "the README documents exactly this quick-try command (docker run $QUICK_TRY_ARGS lo119/rampart:$MINOR)" \
  'grep -qF -- "docker run $QUICK_TRY_ARGS lo119/rampart:$MINOR" "$ROOT/README.md"'
# The README's agent commands: enroll with the env file, then run (read-only here;
# full mode runs compose.agent.yml as shipped).
AGENT_ENROLL_ARGS="--rm --env-file rampart-enroll.env -v rampart-agent:/data"
AGENT_RUN_ARGS="-d --name rampart-agent --restart=unless-stopped --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges --memory 128m --cpus 0.5 -v /var/run/docker.sock:/var/run/docker.sock -v rampart-agent:/data -e RAMPART_AGENT_MODE=read-only"
check "the README documents exactly these agent commands (docker run $AGENT_ENROLL_ARGS …, docker run $AGENT_RUN_ARGS lo119/rampart-agent:$MINOR)" \
  'grep -qF -- "docker run $AGENT_ENROLL_ARGS lo119/rampart-agent:$MINOR enroll" "$ROOT/README.md" && grep -qF -- "docker run $AGENT_RUN_ARGS lo119/rampart-agent:$MINOR" "$ROOT/README.md"'

# 1. Images --------------------------------------------------------------------
case "$(uname -m)" in x86_64 | amd64) PLATFORM=linux/amd64 ;; aarch64 | arm64) PLATFORM=linux/arm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; esac
REVISION=$(git -C "$ROOT" rev-parse HEAD 2> /dev/null || echo unknown)
build() { # <tag> <context> [dockerfile]
  step "building $1 ($PLATFORM)"
  docker buildx build ${DOGFOOD_BUILDER:+--builder "$DOGFOOD_BUILDER"} --platform "$PLATFORM" --load -t "$1" \
    --build-arg VERSION="$VERSION" --build-arg REVISION="$REVISION" ${3:+-f "$3"} "$2"
}
[ -n "$IMAGE" ] || { IMAGE=rampart:dogfood; build "$IMAGE" "$ROOT"; }
[ -n "$PROXY_IMAGE" ] || { PROXY_IMAGE=rampart-socket-proxy:dogfood; build "$PROXY_IMAGE" "$ROOT/docker/socket-proxy"; }
[ -n "$AGENT_IMAGE" ] || { AGENT_IMAGE=rampart-agent:dogfood; build "$AGENT_IMAGE" "$ROOT" "$ROOT/docker/agent/Dockerfile"; }
docker image inspect "$PROXY_IMAGE" > /dev/null
docker image inspect "$IMAGE" > /dev/null
docker image inspect "$AGENT_IMAGE" > /dev/null
label() { docker image inspect -f "{{index .Config.Labels \"$2\"}}" "$1"; }
check "image labels rampart.self=true, rampart.component=app / socket-proxy / agent" \
  '[ "$(label "$IMAGE" rampart.self)/$(label "$IMAGE" rampart.component)/$(label "$PROXY_IMAGE" rampart.self)/$(label "$PROXY_IMAGE" rampart.component)/$(label "$AGENT_IMAGE" rampart.self)/$(label "$AGENT_IMAGE" rampart.component)" = true/app/true/socket-proxy/true/agent ]'
entrypoint() { docker image inspect -f "{{index .Config.Entrypoint 0}} {{index .Config.Entrypoint 1}}" "$1"; }
check "the three images start through drop-privileges (no DOCKER_GID needed)" \
  '[ "$(entrypoint "$IMAGE")" = "/usr/local/bin/drop-privileges 1000:1000" ] && [ "$(entrypoint "$PROXY_IMAGE")" = "/usr/local/bin/drop-privileges 65534:65534" ] && [ "$(entrypoint "$AGENT_IMAGE")" = "/usr/local/bin/drop-privileges 1000:1000" ]'
check "the app and agent images have a healthcheck" '[ -n "$(docker image inspect -f "{{if .Config.Healthcheck}}{{.Config.Healthcheck.Test}}{{end}}" "$IMAGE")" ] && [ -n "$(docker image inspect -f "{{if .Config.Healthcheck}}{{.Config.Healthcheck.Test}}{{end}}" "$AGENT_IMAGE")" ]'
check "image exposes 9443 only" '[ "$(docker image inspect -f "{{range \$p, \$_ := .Config.ExposedPorts}}{{\$p}} {{end}}" "$IMAGE")" = "9443/tcp " ]'
check "the agent image exposes nothing (it dials out)" '[ -z "$(docker image inspect -f "{{range \$p, \$_ := .Config.ExposedPorts}}{{\$p}}{{end}}" "$AGENT_IMAGE")" ]'

# 2. Throwaway daemon ------------------------------------------------------------
step "starting two throwaway Docker daemons ($DIND_NAME for Rampart, $DIND2_NAME for its agent)"
docker rm -f -v "$DIND_NAME" "$DIND2_NAME" > /dev/null 2>&1 || true
docker network rm "$NET" > /dev/null 2>&1 || true
docker network create --label rampart.e2e=1 "$NET" > /dev/null
docker run -d --privileged --name "$DIND_NAME" --label rampart.e2e=1 --network "$NET" -e DOCKER_TLS_CERTDIR= \
  -p "127.0.0.1:$DIND_PORT:2375" -p "127.0.0.1:$PORT:9443" "$DIND_IMAGE" --registry-mirror=http://127.0.0.1:5000 > /dev/null
docker run -d --privileged --name "$DIND2_NAME" --label rampart.e2e=1 --network "$NET" -e DOCKER_TLS_CERTDIR= \
  -p "127.0.0.1:$DIND2_PORT:2375" "$DIND_IMAGE" --registry-mirror=http://127.0.0.1:5000 > /dev/null
for _ in $(seq 1 60); do DH info > /dev/null 2>&1 && DH2 info > /dev/null 2>&1 && break; sleep 1; done
DH info > /dev/null
DH2 info > /dev/null
docker save "$IMAGE" "$PROXY_IMAGE" | DH load -q > /dev/null
docker save "$AGENT_IMAGE" | DH2 load -q > /dev/null
SOCK_GID=$(docker exec "$DIND_NAME" stat -c %g /var/run/docker.sock)
SOCK2_GID=$(docker exec "$DIND2_NAME" stat -c %g /var/run/docker.sock)
echo "  daemons up, images loaded, docker.sock groups $SOCK_GID and $SOCK2_GID (nobody passes them on)"

# The proxy and agent images through a registry, as users get them (Rampart
# verifies their RepoDigest): each daemon's mirror is a registry inside it.
through_mirror() { # <daemon container> <docker host> <image> <published> <repo>
  local ctr=$1 host=$2 image=$3 published=$4 repo=$5 id
  # Pulled from Docker Hub (the mirror isn't up yet): retried, a dropped connection isn't a gate failure.
  for _ in 1 2 3; do docker -H "$host" pull -q "$REGISTRY_IMAGE" > /dev/null && break; sleep 5; done
  docker -H "$host" image inspect "$REGISTRY_IMAGE" > /dev/null
  docker -H "$host" run -d --name rp-dogfood-registry --label rampart.e2e=1 -p 127.0.0.1:5000:5000 "$REGISTRY_IMAGE" > /dev/null
  for _ in $(seq 1 30); do docker exec "$ctr" wget -q -O /dev/null http://127.0.0.1:5000/v2/ 2> /dev/null && break; sleep 1; done
  docker -H "$host" tag "$image" "127.0.0.1:5000/$published"
  docker -H "$host" push -q "127.0.0.1:5000/$published" > /dev/null
  id=$(docker -H "$host" image inspect -f '{{.Id}}' "$image")
  docker -H "$host" rmi -f "127.0.0.1:5000/$published" "$image" > /dev/null
  docker -H "$host" pull -q "$published" > /dev/null
  check "$image pulled through the mirror as $published (same image, RepoDigest $repo@sha256:…)" \
    '[ "$(docker -H "$host" image inspect -f "{{.Id}}" "$published")" = "$id" ] && docker -H "$host" image inspect -f "{{range .RepoDigests}}{{println .}}{{end}}" "$published" | grep -E "^(docker.io/)?$repo@sha256:[a-f0-9]{64}\$" > /dev/null'
  # Gone before Rampart looks: posture judges every container on the daemon.
  docker -H "$host" rm -f -v rp-dogfood-registry > /dev/null
  docker -H "$host" rmi -f "$REGISTRY_IMAGE" > /dev/null
}
through_mirror "$DIND_NAME" "$DIND" "$PROXY_IMAGE" "$PROXY_PUBLISHED" "$PROXY_REPO"
PROXY_IMAGE=$PROXY_PUBLISHED
through_mirror "$DIND2_NAME" "$DIND2" "$AGENT_IMAGE" "$AGENT_PUBLISHED" "$AGENT_REPO"

# Shared checks -------------------------------------------------------------------
# On $DIND (Rampart's daemon), or $DIND2 while ON=DH2 (the agent's).
ON=DH
status() { "$ON" exec "$1" cat "/proc/$2/status"; } # <container> <pid>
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
ADMIN="$WORK/admin.json"
if ! DOGFOOD_MODE=compose DOGFOOD_SETUP_TOKEN="$TOKEN" DOGFOOD_ADMIN_FILE="$ADMIN" NODE_EXTRA_CA_CERTS="$CA" node "$ROOT/scripts/dogfood-check.mjs" "$URL"; then FAILED=1; fi
[ -s "$ADMIN" ] || { echo "dogfood-check.mjs didn't sign in: can't check the agent" >&2; exit 1; }
agent_check() { DOGFOOD_ADMIN_FILE="$ADMIN" NODE_EXTRA_CA_CERTS="$CA" node "$ROOT/scripts/dogfood-agent.mjs" "$@"; }
# <label> <container>: on $DIND2, as 1000 with its socket's group, no capabilities, read-only, not listening.
agent_container_checks() {
  local who=$1 ctr=$2 listening
  check "$who: logs say it dropped root, with the socket's group" \
    'DH2 logs "$ctr" 2>&1 | grep "dropping root: running as 1000:1000, with group $SOCK2_GID for /var/run/docker.sock" > /dev/null'
  ON=DH2
  privileges "$who (node, PID 1)" "$ctr" 1 1000 "$SOCK2_GID"
  ON=DH
  check "$who: root filesystem is read-only" '! DH2 exec "$ctr" touch /app/.write-test 2> /dev/null'
  # As 1000: root in the container has no capability to read 1000's files, which is the point.
  check "$who: key and state in /data, 1000 only (folder 700, files 600)" \
    '[ "$(DH2 exec -u 1000:1000 "$ctr" stat -c "%a %u" /data /data/agent-key /data/agent.json)" = "$(printf "700 1000\n600 1000\n600 1000")" ]'
  # The agent only dials out: none of its process's sockets is a TCP socket in
  # LISTEN (state 0A in /proc/net/tcp*). The namespace-wide list isn't enough on its
  # own: on a compose network, Docker's embedded DNS listens on 127.0.0.11 in it.
  listening=$(DH2 exec -u 1000:1000 "$ctr" sh -c \
    'awk "\$4 == \"0A\" { print \$10 }" /proc/net/tcp /proc/net/tcp6 | while read -r i; do ls -l /proc/1/fd | grep -F "socket:[$i]"; done; true' | wc -l)
  check "$who: its process listens on nothing (no socket in LISTEN), no port published" \
    '[ "$listening" -eq 0 ] && [ "$(DH2 exec -u 1000:1000 "$ctr" ls -l /proc/1/fd | grep -c socket:)" -gt 0 ] && [ "$(DH2 inspect -f "{{json .NetworkSettings.Ports}}" "$ctr")" = "{}" ]'
  check "$who: healthy (connected)" '[ "$(DH2 inspect -f "{{.State.Health.Status}}" "$ctr")" = healthy ]'
}
agent_stop_checks() { # <container> <stop command…>
  local c=$1 start ms
  shift
  start=$(date +%s%N)
  "$@" > /dev/null 2>&1
  ms=$((($(date +%s%N) - start) / 1000000))
  check "agent stop took ${ms} ms (< 10000), exit code 0" '[ "$ms" -lt 10000 ] && [ "$(DH2 inspect -f "{{.State.ExitCode}}" "$c")" = 0 ]'
}

step "agent: enroll on the second daemon with the env file (docker run $AGENT_ENROLL_ARGS … enroll)"
RAMPART_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$DIND_NAME")
ENROLL_ENV="$WORK/rampart-enroll.env"
(umask 077 && agent_check enroll "$URL" "https://$RAMPART_IP:9443" > "$ENROLL_ENV")
TOKEN_SECRET=$(sed -n 's/^RAMPART_ENROLL_TOKEN=[^.]*\.//p' "$ENROLL_ENV")
ENROLLED=$(DH2 run ${AGENT_ENROLL_ARGS/rampart-enroll.env/$ENROLL_ENV} "$AGENT_PUBLISHED" enroll 2>&1 || true)
echo "$ENROLLED" | sed 's/^/  /'
check "enrolled with Rampart at https://$RAMPART_IP:9443" 'echo "$ENROLLED" | grep "enrolled as environment" > /dev/null'
check "no part of the token's secret in its output" '[ -n "$TOKEN_SECRET" ] && ! echo "$ENROLLED" | grep -F -- "$TOKEN_SECRET" > /dev/null'
check "the token is single use: a second enrollment with it is refused" \
  '! DH2 run --rm --env-file "$ENROLL_ENV" -v rp-dogfood-reuse:/data "$AGENT_PUBLISHED" enroll > /dev/null 2>&1'
DH2 volume rm rp-dogfood-reuse > /dev/null 2>&1 || true
rm -f "$ENROLL_ENV"

step "agent: full mode (compose.agent.yml as shipped, $AGENT_PUBLISHED)"
DCA up -d --quiet-pull --wait --wait-timeout 120 || { DCA logs agent | tail -30; FAILED=1; }
AGENT=$(DCA ps -q agent)
DCA logs agent 2>&1 | grep -E '\[(entrypoint|agent)\]' | sed 's/^/  /' || true
agent_container_checks "agent (full)" "$AGENT"
if ! agent_check check "$URL" full; then FAILED=1; fi
agent_stop_checks "$AGENT" DCA stop agent
DCA down > /dev/null 2>&1 # keeps the rampart-agent volume: the same enrollment runs read-only

step "agent: read-only mode (docker run $AGENT_RUN_ARGS)"
# shellcheck disable=SC2086 # the documented arguments, word-split on purpose
DH2 run $AGENT_RUN_ARGS "$AGENT_PUBLISHED" > /dev/null
for _ in $(seq 1 45); do
  [ "$(DH2 inspect -f '{{.State.Health.Status}}' rampart-agent)" = healthy ] && break
  sleep 2
done
DH2 logs rampart-agent 2>&1 | grep -E '\[(entrypoint|agent)\]' | sed 's/^/  /' || true
agent_container_checks "agent (read-only)" rampart-agent
if ! agent_check check "$URL" read-only; then FAILED=1; fi
# Past Rampart's own refusal: the raw request on Rampart's local endpoint for this agent
# (/data/agents/<env>.sock, what dockerode and compose use) reaches the agent, which refuses it.
RAW_REFUSAL=$(DH exec -u 1000:1000 "$APP" node -e '
  const fs = require("node:fs"), http = require("node:http");
  const sock = fs.readdirSync("/data/agents").find((f) => f.endsWith(".sock"));
  const req = http.request({ socketPath: `/data/agents/${sock}`, method: "POST", path: `/v1.47/containers/${process.argv[1]}/restart` }, (res) => {
    let body = ""; res.on("data", (d) => (body += d));
    res.on("end", () => console.log(res.statusCode, res.headers["x-rampart-tunnel"], body));
  });
  req.on("error", (e) => console.log("error", e.message)); req.end();
' "$(DH2 inspect -f '{{.Id}}' rampart-agent)" 2>&1 || true)
echo "  $RAW_REFUSAL"
check "the agent's allowlist refuses a change sent past Rampart's API (403 read_only)" \
  'echo "$RAW_REFUSAL" | grep -E "^403 read_only .*This agent is read-only" > /dev/null'
check "the agent logged the refusal itself (method, path, stream, reason; no body)" \
  'DH2 logs rampart-agent 2>&1 | grep -E "^\[relay\] refused stream=[0-9]+ POST \"(/v[0-9.]+)?/containers/[0-9a-f]+/restart\" status=403 .*reason=\"the agent is read-only\"" > /dev/null'
agent_stop_checks rampart-agent DH2 stop rampart-agent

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
echo "[dogfood] PASSED: $IMAGE passes its own gate, with compose and with docker run, and $AGENT_IMAGE with compose.agent.yml (full) and docker run (read-only)"
