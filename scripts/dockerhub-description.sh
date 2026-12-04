#!/usr/bin/env bash
# Set Docker Hub repository descriptions from Markdown files (release.yml, `publish`).
#
#   scripts/dockerhub-description.sh [--check] <namespace/repo>=<file.md> …
#
# Each file starts with an HTML comment holding the short description (at most 100
# characters, Docker Hub's limit); the rest is the overview (at most 25,000):
#
#   <!-- description: Docker management UI, secure by default. -->
#
# --check only validates the files (no network). Otherwise DOCKERHUB_USERNAME and
# DOCKERHUB_TOKEN (a personal access token) come from the environment: the token is
# sent on stdin, and the short-lived API token goes in a header file, so neither
# appears on a command line.
#
# Descriptions are cosmetic, and Docker Hub's API has no documented update call
# (this uses PATCH /v2/repositories/<ns>/<repo>/, the long-standing one): any
# failure is a warning (exit 0), never a failed release. Validation errors exit 1.
set -uo pipefail

CHECK=0
[ "${1:-}" = --check ] && { CHECK=1; shift; }
[ $# -gt 0 ] || { echo "usage: $0 [--check] <namespace/repo>=<file.md> …" >&2; exit 2; }

warn() { echo "::warning::Docker Hub description: $*"; }
short_of() { sed -n '1s/^<!-- description: \(.*\) -->$/\1/p' "$1"; }
full_of() { sed '1{/^<!-- description: .* -->$/d}' "$1" | sed '1{/^$/d}'; }

# Validate every file first.
for pair in "$@"; do
  repo=${pair%%=*} file=${pair#*=}
  [[ "$repo" =~ ^[a-z0-9]+/[a-z0-9._-]+$ ]] || { echo "bad repository: $repo" >&2; exit 1; }
  [ -f "$file" ] || { echo "$file: missing" >&2; exit 1; }
  short=$(short_of "$file")
  [ -n "$short" ] || { echo "$file: line 1 must be <!-- description: … -->" >&2; exit 1; }
  [ "${#short}" -le 100 ] || { echo "$file: short description is ${#short} characters (max 100)" >&2; exit 1; }
  size=$(full_of "$file" | wc -c)
  [ "$size" -le 25000 ] || { echo "$file: overview is $size bytes (max 25000)" >&2; exit 1; }
  echo "$repo: ok (short ${#short}/100, overview $size/25000 bytes)"
done
[ "$CHECK" = 1 ] && exit 0

if [ -z "${DOCKERHUB_USERNAME:-}" ] || [ -z "${DOCKERHUB_TOKEN:-}" ]; then
  warn "DOCKERHUB_USERNAME or DOCKERHUB_TOKEN is not set; descriptions not updated"
  exit 0
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
umask 077

# Short-lived API token (10 minutes); the PAT goes in on stdin.
if ! jq -n '{identifier: env.DOCKERHUB_USERNAME, secret: env.DOCKERHUB_TOKEN}' \
  | curl -sS --fail-with-body --proto '=https' -X POST -H 'Content-Type: application/json' \
      --data @- -o "$TMP/login.json" https://hub.docker.com/v2/auth/token; then
  warn "sign-in failed ($(jq -r '.detail // .message // empty' "$TMP/login.json" 2> /dev/null))"
  exit 0
fi
jq -r '"Authorization: Bearer \(.access_token)"' "$TMP/login.json" > "$TMP/auth.header"

for pair in "$@"; do
  repo=${pair%%=*} file=${pair#*=}
  if jq -n --arg d "$(short_of "$file")" --rawfile f <(full_of "$file") '{description: $d, full_description: $f}' \
    | curl -sS --fail-with-body --proto '=https' -X PATCH -H @"$TMP/auth.header" -H 'Content-Type: application/json' \
        --data @- -o "$TMP/patch.json" "https://hub.docker.com/v2/repositories/$repo/"; then
    echo "$repo: description updated"
  else
    warn "$repo not updated ($(jq -r '.detail // .message // empty' "$TMP/patch.json" 2> /dev/null)). A 401/403 may mean the token needs a wider scope; or paste $file in the repository's settings."
  fi
done
exit 0
