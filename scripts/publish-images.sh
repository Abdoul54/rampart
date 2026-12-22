#!/usr/bin/env bash
# Publish the gated OCI archives to every registry (release.yml, `publish` job).
#
#   scripts/publish-images.sh push          push, check digests, sign, SBOMs
#   scripts/publish-images.sh move-floating point X.Y (and latest) at the pushed digests
#
# Environment:
#   REGISTRIES   space-separated prefixes, e.g. "ghcr.io/abdoul54 docker.io/lo119".
#                The first one is read for SBOMs (GHCR: no Docker Hub pull limits).
#   IMAGES_DIR   the build job's archives: <image>.tar and digests.txt ("<image>.tar sha256:…")
#   VERSION      X.Y.Z;  REBUILD  true|false
#   FLOATING     the tags to move, "X.Y" or "X.Y latest" (move-floating)
#   PRIMARY      the tag `push` published (move-floating)
#   TRIVY        Trivy binary (push; SBOMs);  SBOM_DIR  where SBOMs go
#   GITHUB_OUTPUT / GITHUB_ENV   step outputs and env (default: /dev/null)
#
# Registry credentials come from the Docker config (`cosign login`), which cosign,
# skopeo and Trivy all read.
#
# Every registry gets exactly the archive's bytes (`skopeo copy --all
# --preserve-digests`), so an image has the same index digest everywhere; the
# script checks that after pushing. Tags are immutable: a tag that already exists
# is accepted only if it already points to this digest, so "Re-run failed jobs"
# resumes a publish that stopped half-way (e.g. one registry pushed, not the other).
set -euo pipefail

IMAGES=(rampart rampart-socket-proxy rampart-agent)
read -r -a REGS <<< "${REGISTRIES:?REGISTRIES is required}"
DIR=${IMAGES_DIR:?IMAGES_DIR is required}
OUT=${GITHUB_OUTPUT:-/dev/null}
ENVF=${GITHUB_ENV:-/dev/null}
fail() { echo "::error::$*" >&2; exit 1; }
log() { echo "[publish] $*"; }

# The index digest the gate tested, from the build job's archive.
expected() { awk -v f="$1.tar" '$1 == f { print $2 }' "$DIR/digests.txt"; }
key() { # the output/env name: rampart, proxy, agent
  case "$1" in rampart) echo rampart ;; rampart-socket-proxy) echo proxy ;; rampart-agent) echo agent ;; *) fail "unknown image $1" ;; esac
}

# The digest a remote reference resolves to: sha256 of the manifest bytes as served
# (through a file: $() would strip a trailing newline and change the hash).
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
read_digest() { # non-zero (skopeo's error in $TMP/inspect.err) if unreadable
  skopeo inspect --raw "docker://$1" > "$TMP/manifest" 2> "$TMP/inspect.err" || return 1
  echo "sha256:$(sha256sum < "$TMP/manifest" | cut -d' ' -f1)"
}
remote_digest() {
  read_digest "$1" || { cat "$TMP/inspect.err" >&2; fail "can't read $1"; }
}

# The digest a tag we just wrote resolves to. Docker Hub can serve the previous
# manifest (or none) for a few seconds after a write (0.6.1: the 0.6 tag read
# wrong ~1 s after the copy, right minutes later), so a read that doesn't match
# yet is retried for ~30 s; the last try is a plain remote_digest, and the caller
# still fails on a mismatch. Only after our own writes: a tag that existed before
# is read once, so a different digest there is refused straight away (immutable).
SETTLE_TRIES=10 SETTLE_DELAY=3
settled_digest() { # <reference> <expected digest>
  local have i
  for (( i = 1; i < SETTLE_TRIES; i++ )); do
    if have=$(read_digest "$1") && [ "$have" = "$2" ]; then
      echo "$have"
      return
    fi
    log "$1: serves ${have:-nothing readable} yet, not $2; reading again in ${SETTLE_DELAY}s" >&2
    sleep "$SETTLE_DELAY"
  done
  remote_digest "$1"
}

# Tags of a repository. A missing GHCR package is "no tags" for a first release
# only (GHCR answers "name unknown", or 403 for the token). Anything else fails:
# an unreadable registry must never look like a free tag. A Docker Hub repository
# must exist (create it as public by hand first), or pushing would create it with
# the account's default privacy.
UNKNOWN='name unknown|NAME_UNKNOWN|repository name not known'
tags_of() { # <registry prefix> <image>
  local out missing=$UNKNOWN
  if out=$(skopeo list-tags "docker://$1/$2" 2>&1); then
    jq -r '(.Tags // [])[]' <<< "$out"
    return
  fi
  [ "${REBUILD:-false}" = true ] || missing="$missing|Requesting bearer token: invalid status code from registry 403"
  if [[ "$1" == ghcr.io/* ]] && grep -qiE "$missing" <<< "$out"; then
    echo "[publish] $1/$2: no package yet" >&2
    return
  fi
  # Docker Hub's registry also answers "name unknown" for a repository created on
  # hub.docker.com that was never pushed to. The Hub API tells the two apart: it's
  # "no tags yet" only if the repository exists and is public.
  if [[ "$1" == docker.io/* ]] && grep -qiE "$UNKNOWN" <<< "$out" && hub_public "${1#docker.io/}" "$2"; then
    echo "[publish] $1/$2: public repository, nothing pushed yet" >&2
    return
  fi
  echo "$out" >&2
  if [[ "$1" == docker.io/* ]]; then
    echo "::error::Can't list $1/$2: does the Docker Hub repository exist (public), and can DOCKERHUB_USERNAME push to it?" >&2
  fi
  return 1
}

# Whether hub.docker.com/r/<namespace>/<repo> exists and is public (anonymous Hub API).
hub_public() {
  curl -fsS --proto '=https' --max-time 30 "https://hub.docker.com/v2/namespaces/$1/repositories/$2" 2> /dev/null \
    | jq -e '.is_private == false' > /dev/null 2>&1
}

cmd_push() {
  : "${VERSION:?}" "${TRIVY:?}" "${SBOM_DIR:?}"
  local reg img want have k
  declare -A tags
  for reg in "${REGS[@]}"; do
    for img in "${IMAGES[@]}"; do tags["$reg/$img"]=$(tags_of "$reg" "$img"); done
  done

  # The tag to publish. Rebuilds: X.Y.Z-rN, N one past the highest in any registry,
  # unless every existing copy of that highest tag already holds this build (a re-run).
  local primary=$VERSION
  if [ "${REBUILD:-false}" = true ]; then
    local last
    last=$(printf '%s\n' "${tags[@]}" | sed -n "s/^${VERSION//./\\.}-r\([0-9]*\)$/\1/p" | sort -n | tail -n1)
    primary=$VERSION-r$(( ${last:-0} + 1 ))
    if [ -n "$last" ]; then
      local resume=true
      for reg in "${REGS[@]}"; do
        for img in "${IMAGES[@]}"; do
          grep -qxF "$VERSION-r$last" <<< "${tags[$reg/$img]}" || continue
          have=$(remote_digest "$reg/$img:$VERSION-r$last")
          if [ "$have" != "$(expected "$img")" ]; then resume=false; fi
        done
      done
      if [ "$resume" = true ]; then
        primary=$VERSION-r$last
        log "resuming $primary (it already holds this build)"
      fi
    fi
  fi
  log "publishing :$primary to ${REGS[*]}"
  echo "primary=$primary" >> "$OUT"

  # Push (or accept an identical existing tag), then check every registry agrees.
  for img in "${IMAGES[@]}"; do
    want=$(expected "$img")
    [[ "$want" == sha256:* ]] || fail "no gated digest for $img in $DIR/digests.txt"
    for reg in "${REGS[@]}"; do
      if grep -qxF "$primary" <<< "${tags[$reg/$img]}"; then
        have=$(remote_digest "$reg/$img:$primary")
        [ "$have" = "$want" ] || fail "$reg/$img:$primary exists with $have, not $want: tags are immutable"
        log "$reg/$img:$primary already holds $want (re-run)"
        continue
      fi
      skopeo copy --all --preserve-digests --digestfile "$DIR/$img.pushed" "oci-archive:$DIR/$img.tar" "docker://$reg/$img:$primary"
      have=$(cat "$DIR/$img.pushed")
      [ "$have" = "$want" ] || fail "$reg/$img: pushed $have, gated $want"
      log "$reg/$img:$primary → $have"
    done
    for reg in "${REGS[@]}"; do
      have=$(settled_digest "$reg/$img:$primary" "$want")
      [ "$have" = "$want" ] || fail "$reg/$img:$primary resolves to $have, expected $want"
    done
    log "$img: every registry serves $want"
  done

  # Keyless signatures (index and platform manifests). Stored next to the image,
  # so each registry gets its own.
  for img in "${IMAGES[@]}"; do
    for reg in "${REGS[@]}"; do cosign sign --yes --recursive "$reg/$img@$(expected "$img")"; done
  done

  # Platform digests (from the archive's own index) and SBOMs (pinned Trivy, first registry).
  mkdir -p "$SBOM_DIR"
  for img in "${IMAGES[@]}"; do
    want=$(expected "$img")
    k=$(key "$img")
    echo "$k=$want" >> "$OUT"
    echo "${k}_digest=$want" >> "$ENVF"
    tar -xOf "$DIR/$img.tar" "blobs/sha256/${want#sha256:}" \
      | jq -r '.manifests[] | select(.platform.os == "linux") | "\(.platform.architecture) \(.digest)"' \
      | while read -r arch pdigest; do
          echo "${k}_${arch}=$pdigest" >> "$ENVF"
          "$TRIVY" image --quiet --skip-version-check --image-src remote --format spdx-json \
            --output "$SBOM_DIR/$img-$arch.spdx.json" "${REGS[0]}/$img@$pdigest"
        done
  done
}

# Only X.Y and latest move: anything else here would overwrite an immutable tag.
cmd_move_floating() {
  : "${FLOATING:?}" "${PRIMARY:?}"
  local reg img want have tag
  local -a floating
  read -r -a floating <<< "$FLOATING"
  for tag in "${floating[@]}"; do
    [[ "$tag" =~ ^([0-9]+\.[0-9]+|latest)$ ]] || fail "not a floating tag: $tag"
  done
  for img in "${IMAGES[@]}"; do
    want=$(expected "$img")
    for reg in "${REGS[@]}"; do
      for tag in "${floating[@]}"; do
        skopeo copy --all --preserve-digests "docker://$reg/$img@$want" "docker://$reg/$img:$tag"
        have=$(settled_digest "$reg/$img:$tag" "$want")
        [ "$have" = "$want" ] || fail "$reg/$img:$tag doesn't resolve to $want"
        log "$reg/$img:$tag → $want ($PRIMARY)"
      done
    done
  done
}

case "${1:-}" in
  push) cmd_push ;;
  move-floating) cmd_move_floating ;;
  *) echo "usage: $0 push|move-floating" >&2; exit 2 ;;
esac
