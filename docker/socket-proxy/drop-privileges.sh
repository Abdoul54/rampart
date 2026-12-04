#!/bin/sh
# drop-privileges [-q] <uid>:<gid> <command> [args...]
#
# Entrypoint of both Rampart images (the app and its socket proxy; the app's
# Dockerfile copies this file from here).
#
# Started as root, which is the default with `docker run`: it finds the group
# that owns the mounted Docker socket, then becomes <uid>:<gid> with that group
# as its only supplementary group, with no capabilities and no_new_privs, and
# execs <command> in place (same PID). Nobody has to look up the socket's group
# (DOCKER_GID) any more.
#
# Started as non-root (compose's `user:`), it execs <command> unchanged.
#
# The switch needs CAP_SETUID and CAP_SETGID, nothing else (compose.yml:
# cap_drop ALL, cap_add SETUID + SETGID). The kernel clears every capability
# when the uid changes from 0, --inh-caps clears the inheritable set, and
# --no-new-privs stops setuid binaries and file capabilities from bringing any
# back, even when the container itself runs without no-new-privileges.
set -eu

quiet=0
if [ "${1:-}" = -q ]; then quiet=1; shift; fi # healthchecks: no log line
if [ $# -lt 2 ]; then
  echo "usage: drop-privileges [-q] <uid>:<gid> <command> [args...]" >&2
  exit 64
fi
target=$1
shift
uid=${target%%:*}
gid=${target#*:}

if [ "$(id -u)" != 0 ]; then exec "$@"; fi

case "${DOCKER_HOST:-}" in
  unix://*) socket=${DOCKER_HOST#unix://} ;;
  "") socket=${SOCKET_PATH:-/var/run/docker.sock} ;;
  *) socket="" ;; # tcp:// (the socket proxy): no local socket to join
esac

groups=--clear-groups
note=""
if [ -n "$socket" ] && [ -S "$socket" ]; then
  socket_gid=$(stat -c %g "$socket")
  perms=$(stat -c %A "$socket")
  case "$perms" in
    ????rw????)
      groups="--groups=$socket_gid"
      note=", with group $socket_gid for $socket"
      # Docker Desktop and rootless Docker show the socket as root:root inside containers.
      [ "$socket_gid" = 0 ] && note="$note (the socket belongs to group 0 here, as with Docker Desktop or rootless Docker)"
      ;;
    *??????rw?) note=", $socket is world-writable" ;;
    *)
      echo "[entrypoint] $socket is $perms, owned by $(stat -c %u:%g "$socket"): its group can't use it, so this container can't reach Docker as an unprivileged user." >&2
      ;;
  esac
fi

[ "$quiet" = 1 ] || echo "[entrypoint] dropping root: running as $uid:$gid$note, no capabilities, no-new-privileges"
# shellcheck disable=SC2086 # $groups is one option
exec setpriv --reuid="$uid" --regid="$gid" $groups --inh-caps=-all --no-new-privs -- "$@"
