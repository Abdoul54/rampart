import type { ExecShell } from "@bulkhead/shared";

/*
 * Commands run inside containers. Nothing user-provided is ever interpolated
 * into a shell command line:
 * - the shell comes from this allowlist and is passed as a separate argument
 *   ($0), not spliced into the script;
 * - a user override only ever goes into Docker's `User` field;
 * - the cleanup script is a constant; its inputs (a digits-only PID and a
 *   UUID marker we generated) are positional arguments it validates again.
 */

/** Allowlisted shells -> what `exec` runs. */
export const SHELL_PATHS: Record<ExecShell, string> = { sh: "/bin/sh", bash: "bash", ash: "ash" };

/** Prints its PID (the session leader, inside the container's PID namespace), then becomes the shell. */
export const SHELL_WRAPPER = 'printf "BULKHEAD_PID=%s\\n" "$$"; exec "$0"';

export function shellCommand(shell: ExecShell): string[] {
  const path = SHELL_PATHS[shell];
  if (!path) throw new Error("Unknown shell");
  return ["/bin/sh", "-c", SHELL_WRAPPER, path];
}

/** Env marker on every exec'd shell; children inherit it. */
export const EXEC_MARKER_VAR = "BULKHEAD_EXEC";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Kills every process that belongs to an exec session: in the shell's session
 * (when the PID is known) or carrying the env marker (covers processes that
 * escaped with setsid, and the startup reaper, which has no PID). Never kills
 * PID 1 or itself. Run as root (User "0") so it can kill shells started as
 * another user.
 */
export const CLEANUP_SCRIPT = `sid="$1"; marker="$2"
case "$sid" in ''|*[!0-9]*) sid= ;; esac
case "$marker" in ''|*[!0-9a-f-]*) exit 2 ;; esac
want="${EXEC_MARKER_VAR}=$marker"
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  if [ "$p" = "$$" ] || [ "$p" = 1 ]; then continue; fi
  hit=
  if [ -n "$sid" ] && read -r st < "$d/stat" 2>/dev/null; then
    st=\${st##*) }
    set -- $st
    [ "$4" = "$sid" ] && hit=1
  fi
  if [ -z "$hit" ] && tr '\\0' '\\n' < "$d/environ" 2>/dev/null | grep -qx "$want"; then hit=1; fi
  if [ -n "$hit" ]; then kill -9 "$p" 2>/dev/null; fi
done
exit 0`;

export function cleanupCommand(pid: number | null, marker: string): string[] {
  if (!UUID.test(marker)) throw new Error("Invalid exec marker");
  return ["/bin/sh", "-c", CLEANUP_SCRIPT, "bulkhead-cleanup", pid ? String(pid) : "", marker];
}

/**
 * Strips the wrapper's PID line from the start of the output. Only the first
 * line is considered, and only `BULKHEAD_PID=<digits>`; anything else on that
 * line is passed through untouched, and later BULKHEAD_PID lines (e.g. echoed
 * by a user) are just output.
 */
export class PidMarkerParser {
  #done = false;
  #head: Buffer = Buffer.alloc(0);
  pid: number | null = null;

  /** Returns bytes to forward to the client. */
  push(chunk: Buffer): Buffer {
    if (this.#done) return chunk;
    this.#head = Buffer.concat([this.#head, chunk]);
    const nl = this.#head.indexOf(10);
    if (nl === -1) {
      if (this.#head.length < 64) return Buffer.alloc(0);
      return this.#finish(this.#head); // too long to be the marker
    }
    const first = this.#head.subarray(0, nl).toString("latin1").replace(/\r$/, "");
    const m = /^BULKHEAD_PID=(\d{1,10})$/.exec(first);
    const pid = m ? Number(m[1]) : Number.NaN;
    if (m && Number.isSafeInteger(pid) && pid > 1) {
      this.pid = pid;
      return this.#finish(this.#head.subarray(nl + 1));
    }
    return this.#finish(this.#head);
  }

  #finish(rest: Buffer): Buffer {
    this.#done = true;
    this.#head = Buffer.alloc(0);
    return rest;
  }
}
