import type { ExecEndReason, ExecServerMessage, ExecShell } from "@bulkhead/shared";
import { WS_CLOSE } from "@bulkhead/shared";
import {
  DOCKER_ACTION_TIMEOUT_MS,
  DOCKER_TIMEOUT_MS,
  type DockerContainer,
  type DockerExec,
  type ExecStream,
  withTimeout,
} from "../environments/docker.ts";
import { cleanupCommand, EXEC_MARKER_VAR, PidMarkerParser, shellCommand } from "./wrapper.ts";

export interface ExecTimeouts {
  idleMs: number;
  idleWarningMs: number;
  maxMs: number;
  maxWarningMs: number;
  /** Longest wait for the shell's first output before typeahead is released anyway. */
  typeaheadHoldMs?: number;
  /** Longest wait for the terminal's answer to a cursor-position query. */
  cursorReplyWaitMs?: number;
}

/** A shell asking the terminal where the cursor is (busybox ash does it at every prompt). */
const CURSOR_QUERY = "\x1b[6n";
/**
 * After the shell's first output, wait this long before releasing typeahead:
 * ash writes its prompt and its cursor query separately, and keys released
 * between the two land in the window it mangles.
 */
const PROMPT_SETTLE_MS = 100;
/**
 * Gap between forwarding the cursor answer and the held keys. After parsing
 * the answer, busybox keeps reading for ~50 ms (its escape-sequence timeout)
 * and discards what arrives then: keys sent within that window lose their
 * first bytes. Measured on alpine:3: 40 ms loses keys, 60 ms+ is safe.
 */
const CURSOR_REPLY_GAP_MS = 120;
/** The terminal's answer: ESC [ row ; col R, sent by xterm as one message. */
const CURSOR_REPLY = /^\x1b\[\d{1,5};\d{1,5}R$/;

/** Input held while the shell starts is capped; anything past this is dropped. */
export const TYPEAHEAD_MAX_BYTES = 64 * 1024;

export const DEFAULT_EXEC_TIMEOUTS: ExecTimeouts = {
  idleMs: 15 * 60_000,
  idleWarningMs: 60_000,
  maxMs: 60 * 60_000,
  maxWarningMs: 5 * 60_000,
  typeaheadHoldMs: 1500,
  cursorReplyWaitMs: 1000,
};

export interface ExecSocket {
  sendBinary(data: Buffer): void;
  sendJson(message: ExecServerMessage): void;
  close(code: number, reason: string): void;
}

export interface ExecEnded {
  reason: ExecEndReason;
  exitCode: number | null;
  durationMs: number;
  cleaned: boolean;
  message?: string;
}

const CLOSE_CODE: Record<ExecEndReason, number> = {
  client_closed: WS_CLOSE.normal,
  process_exited: WS_CLOSE.normal,
  idle_timeout: WS_CLOSE.idleTimeout,
  max_duration: WS_CLOSE.maxDuration,
  session_revoked: WS_CLOSE.sessionRevoked,
  permission_revoked: WS_CLOSE.permissionRevoked,
  start_failed: WS_CLOSE.startFailed,
  server_shutdown: WS_CLOSE.serverShutdown,
  api_restart: WS_CLOSE.serverShutdown,
};

export function isRootUser(user: string): boolean {
  const name = user.split(":")[0] ?? "";
  return name === "" || name === "0" || name === "root";
}

/**
 * Kill every process of an exec session. Never throws.
 *
 * Pass 1 runs as root: it kills the shell's session (by sid, from the
 * world-readable /proc/<pid>/stat) and any root-owned process carrying the
 * marker. Root can signal anyone, but without CAP_SYS_PTRACE (dropped by
 * Docker) it can't read another user's /proc/<pid>/environ, so a process a
 * non-root shell moved out of its session (`setsid`, `nohup ... &`) is
 * invisible to it. Pass 2 runs as the session's own user, who can read its
 * own processes' environ, and kills those by marker.
 *
 * `owner` is set when the shell ran as a non-root user: `user` is the
 * override, or undefined for the container's default user.
 */
export async function killExecSession(
  container: DockerContainer,
  pid: number | null,
  marker: string,
  owner?: { user: string | undefined },
): Promise<boolean> {
  const asRoot = await runCleanup(container, cleanupCommand(pid, marker), "0");
  if (!owner) return asRoot;
  const asOwner = await runCleanup(container, cleanupCommand(null, marker), owner.user);
  return asRoot && asOwner;
}

async function runCleanup(container: DockerContainer, cmd: string[], user: string | undefined): Promise<boolean> {
  try {
    const exec = await withTimeout(
      container.exec({
        Cmd: cmd,
        ...(user === undefined ? {} : { User: user }),
        Tty: false,
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
      }),
    );
    const stream = await withTimeout(exec.start({ hijack: true, stdin: false }));
    await withTimeout(
      new Promise<void>((resolve) => {
        stream.on("end", resolve);
        stream.on("close", resolve);
        stream.on("error", () => resolve());
        stream.resume();
      }),
      DOCKER_ACTION_TIMEOUT_MS,
    );
    return true;
  } catch (error) {
    console.error("[exec] cleanup failed", error);
    return false;
  }
}

/**
 * One interactive shell in a container, bound to one WebSocket. However it
 * ends (client gone, timeout, revoked access, shell exit), the shell and
 * everything it started are killed: Docker keeps exec processes running when
 * the attached stream drops.
 */
export class ExecSession {
  readonly marker: string;
  readonly shell: ExecShell;
  readonly user: string | undefined;
  readonly #container: DockerContainer;
  readonly #socket: ExecSocket;
  readonly #timeouts: ExecTimeouts;
  readonly #onEnded: (ended: ExecEnded) => void;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #pid = new PidMarkerParser();
  #exec: DockerExec | undefined;
  #stream: ExecStream | undefined;
  #idleTimers: NodeJS.Timeout[] = [];
  #maxTimers: NodeJS.Timeout[] = [];
  #ending: Promise<void> | undefined;
  /** Who the shell runs as: the override, else the container's default user. */
  #effectiveUser = "";
  /**
   * Typeahead held back from the shell (null while input flows directly).
   *
   * Busybox ash prints its prompt, then asks the terminal for the cursor
   * position (ESC[6n) and mangles keys that arrive before the answer: over a
   * network, whatever was typed in that round trip is lost or garbled. So
   * while a cursor query is outstanding, keys are held, the terminal's reply
   * goes through first, then the held keys (or after `cursorReplyWaitMs`).
   * Input is also held from the start until the shell's first output, or
   * `typeaheadHoldMs`. Capped at TYPEAHEAD_MAX_BYTES.
   */
  #held: Buffer[] | null = [];
  #heldBytes = 0;
  #holdTimer: NodeJS.Timeout | undefined;
  #awaitingCursorReply = false;
  /** Last bytes of output, to spot a cursor query split across chunks. */
  #outputTail = "";

  constructor(deps: {
    container: DockerContainer;
    shell: ExecShell;
    user: string | undefined;
    marker: string;
    socket: ExecSocket;
    timeouts?: ExecTimeouts;
    onEnded: (ended: ExecEnded) => void;
    now?: () => number;
  }) {
    this.#container = deps.container;
    this.shell = deps.shell;
    this.user = deps.user;
    this.marker = deps.marker;
    this.#socket = deps.socket;
    this.#timeouts = deps.timeouts ?? DEFAULT_EXEC_TIMEOUTS;
    this.#onEnded = deps.onEnded;
    this.#now = deps.now ?? Date.now;
    this.#startedAt = this.#now();
  }

  get pid(): number | null {
    return this.#pid.pid;
  }

  async start(opts: { cols: number; rows: number; privileged: boolean; defaultUser: string }): Promise<void> {
    this.#effectiveUser = this.user ?? opts.defaultUser;
    try {
      this.#exec = await withTimeout(
        this.#container.exec({
          Cmd: shellCommand(this.shell),
          Env: [`${EXEC_MARKER_VAR}=${this.marker}`, "TERM=xterm-256color"],
          ...(this.user ? { User: this.user } : {}),
          Tty: true,
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
        }),
      );
      this.#stream = await withTimeout(this.#exec.start({ hijack: true, stdin: true, Tty: true }));
    } catch (error) {
      await this.end("start_failed", { message: error instanceof Error ? error.message.slice(0, 200) : undefined });
      return;
    }
    if (this.#ending) return; // closed while starting

    this.#stream.on("data", (chunk: Buffer) => {
      const out = this.#pid.push(chunk);
      if (!out.length) return;
      this.#socket.sendBinary(out);
      this.#onShellOutput(out);
    });
    this.#stream.on("end", () => void this.end("process_exited"));
    this.#stream.on("close", () => void this.end("process_exited"));
    this.#stream.on("error", () => void this.end("process_exited"));
    void this.resize(opts.cols, opts.rows);

    const user = this.#effectiveUser;
    this.#socket.sendJson({
      type: "ready",
      shell: this.shell,
      user: user || "root",
      privileged: opts.privileged,
      root: isRootUser(user),
      idleTimeoutMs: this.#timeouts.idleMs,
      maxDurationMs: this.#timeouts.maxMs,
    });
    this.#armIdle();
    this.#holdTimer = setTimeout(() => this.#releaseTypeahead(), this.#timeouts.typeaheadHoldMs ?? DEFAULT_EXEC_TIMEOUTS.typeaheadHoldMs);
    const { maxMs, maxWarningMs } = this.#timeouts;
    this.#maxTimers = [
      setTimeout(() => this.#socket.sendJson({ type: "warning", reason: "max_duration", closesInMs: maxWarningMs }), maxMs - maxWarningMs),
      setTimeout(() => void this.end("max_duration"), maxMs),
    ];
  }

  /** Keystrokes from the client. Only input counts as activity. */
  input(data: Buffer): void {
    if (this.#ending || !this.#stream) return;
    if (this.#awaitingCursorReply && CURSOR_REPLY.test(data.toString("latin1"))) {
      // The answer first, alone; then what was typed meanwhile.
      this.#stream.write(data);
      this.#awaitingCursorReply = false;
      clearTimeout(this.#holdTimer);
      this.#holdTimer = setTimeout(() => this.#releaseTypeahead(), CURSOR_REPLY_GAP_MS);
    } else if (this.#held) {
      if (this.#heldBytes + data.length <= TYPEAHEAD_MAX_BYTES) {
        this.#held.push(data);
        this.#heldBytes += data.length;
      }
    } else {
      this.#stream.write(data);
    }
    this.#armIdle();
  }

  #onShellOutput(out: Buffer): void {
    const text = this.#outputTail + out.toString("latin1");
    this.#outputTail = text.slice(-(CURSOR_QUERY.length - 1));
    if (text.includes(CURSOR_QUERY)) {
      this.#held ??= [];
      this.#awaitingCursorReply = true;
      clearTimeout(this.#holdTimer);
      this.#holdTimer = setTimeout(
        () => this.#releaseTypeahead(),
        this.#timeouts.cursorReplyWaitMs ?? DEFAULT_EXEC_TIMEOUTS.cursorReplyWaitMs,
      );
    } else if (this.#held && !this.#awaitingCursorReply) {
      // The shell is up; release unless a cursor query follows right behind.
      clearTimeout(this.#holdTimer);
      this.#holdTimer = setTimeout(() => this.#releaseTypeahead(), PROMPT_SETTLE_MS);
    }
  }

  #releaseTypeahead(): void {
    clearTimeout(this.#holdTimer);
    this.#awaitingCursorReply = false;
    const held = this.#held;
    if (!held) return;
    this.#held = null;
    this.#heldBytes = 0;
    if (held.length && !this.#ending) this.#stream?.write(Buffer.concat(held));
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (!this.#exec || this.#ending) return;
    try {
      await withTimeout(this.#exec.resize({ w: cols, h: rows }));
    } catch {
      // The exec may not be fully started yet; the next resize will apply.
    }
  }

  #armIdle(): void {
    for (const t of this.#idleTimers) clearTimeout(t);
    const { idleMs, idleWarningMs } = this.#timeouts;
    this.#idleTimers = [
      setTimeout(() => this.#socket.sendJson({ type: "warning", reason: "idle", closesInMs: idleWarningMs }), idleMs - idleWarningMs),
      setTimeout(() => void this.end("idle_timeout"), idleMs),
    ];
  }

  /** Idempotent. Kills the process tree, then reports and closes. */
  end(reason: ExecEndReason, extra: { message?: string | undefined } = {}): Promise<void> {
    this.#ending ??= this.#end(reason, extra);
    return this.#ending;
  }

  async #end(reason: ExecEndReason, extra: { message?: string | undefined }): Promise<void> {
    for (const t of [...this.#idleTimers, ...this.#maxTimers, this.#holdTimer]) clearTimeout(t);
    this.#held = null;
    this.#stream?.destroy();

    let exitCode: number | null = null;
    let cleaned = true;
    if (this.#exec) {
      const owner = isRootUser(this.#effectiveUser) ? undefined : { user: this.user };
      cleaned = await killExecSession(this.#container, this.#pid.pid, this.marker, owner);
      try {
        const info = await withTimeout(this.#exec.inspect(), DOCKER_TIMEOUT_MS);
        exitCode = typeof info.ExitCode === "number" ? info.ExitCode : null;
        if (info.Running === true) {
          cleaned = false;
          console.error(`[exec] session ${this.marker} still running after cleanup`);
        }
      } catch {
        // Container gone: nothing can linger in it.
      }
    }

    const message =
      extra.message ??
      (reason === "process_exited" && exitCode === 127 ? `${this.shell} isn't available in this container` : undefined);
    try {
      this.#socket.sendJson({ type: "ended", reason, exitCode, ...(message ? { message } : {}) });
      this.#socket.close(CLOSE_CODE[reason], reason);
    } catch {
      // Socket already closed.
    }
    this.#onEnded({
      reason,
      exitCode,
      durationMs: this.#now() - this.#startedAt,
      cleaned,
      ...(message ? { message } : {}),
    });
  }
}
