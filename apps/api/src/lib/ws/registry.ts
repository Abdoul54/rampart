import { and, type Db, eq, gt, schema } from "@rampart/db";
import { can, type Permission, WS_CLOSE } from "@rampart/shared";
import { loadRoleAssignments } from "../session.ts";

/** `presence`: one per open tab, so the UI knows at once when the API goes away (no data, no environment). */
export type SocketKind = "logs" | "exec" | "jobs" | "presence";

export interface OpenSocket {
  id: string;
  kind: SocketKind;
  userId: string;
  sessionId: string;
  /** What the socket reads; a presence socket reads nothing and has neither. */
  envId?: string;
  permission?: Permission;
  /**
   * Close the socket with an application close code and reason. May return a
   * promise for work that must finish first (an exec session kills its shell
   * and writes exec.ended).
   */
  close: (code: number, reason: "session_revoked" | "permission_revoked" | "server_shutdown") => void | Promise<void>;
  /** Presence only: push a small message to the tab (see `notify`). */
  send?: (data: string) => void;
}

/** What a presence socket may be told. Never data: only that something changed, so the page refetches (with its own permission checks). */
export type PresenceMessage = { type: "containers" | "jobs"; envId: string };

export const SOCKET_CAPS: Record<SocketKind, number> = { logs: 10, exec: 3, jobs: 10, presence: 20 };
/** Logs, exec and jobs sockets on the whole server. Presence sockets (cheap, one per tab) have their own per-user cap only. */
export const GLOBAL_SOCKET_CAP = 500;

/**
 * Every open logs/exec socket, by user and session. Sockets are closed:
 * - immediately, when this process sees a sign-out or session revocation
 *   (revalidateUser after Better Auth mutations);
 * - within `intervalMs`, by revalidate(): the session must still exist and be
 *   unexpired, and the permission must still be granted. This also catches
 *   changes made outside this process (the reset-password CLI, role changes).
 */
export class SocketRegistry {
  readonly #db: Db;
  readonly #sockets = new Map<string, OpenSocket>();
  readonly #now: () => Date;
  /** Account-level check (enabled, not blocked on 2FA); set at wiring time. */
  allowed: (userId: string) => boolean = () => true;
  #timer: NodeJS.Timeout | undefined;

  constructor(deps: { db: Db; now?: () => Date }) {
    this.#db = deps.db;
    this.#now = deps.now ?? (() => new Date());
  }

  count(userId: string, kind: SocketKind): number {
    let n = 0;
    for (const s of this.#sockets.values()) if (s.userId === userId && s.kind === kind) n++;
    return n;
  }

  /** Open sockets that count toward GLOBAL_SOCKET_CAP (all but presence). */
  get size(): number {
    let n = 0;
    for (const s of this.#sockets.values()) if (s.kind !== "presence") n++;
    return n;
  }

  add(socket: OpenSocket): () => void {
    this.#sockets.set(socket.id, socket);
    return () => this.#sockets.delete(socket.id);
  }

  /** Check one socket against the DB; close it if it may no longer stay open. */
  #check(socket: OpenSocket): void {
    const session = this.#db
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.id, socket.sessionId), gt(schema.sessions.expiresAt, this.#now())))
      .get();
    if (!session) {
      socket.close(WS_CLOSE.sessionRevoked, "session_revoked");
      this.#sockets.delete(socket.id);
      return;
    }
    if (!socket.permission) return;
    if (!this.allowed(socket.userId) || !can(loadRoleAssignments(this.#db, socket.userId), socket.permission, socket.envId ?? null)) {
      socket.close(WS_CLOSE.permissionRevoked, "permission_revoked");
      this.#sockets.delete(socket.id);
    }
  }

  /**
   * Tell open tabs that may read `permission` in `envId` (deny by default:
   * account allowed and the grant, like every route) that something changed.
   */
  notify(message: PresenceMessage, permission: Permission): void {
    const allowedUsers = new Map<string, boolean>();
    for (const socket of this.#sockets.values()) {
      if (socket.kind !== "presence" || !socket.send) continue;
      let ok = allowedUsers.get(socket.userId);
      if (ok === undefined) {
        ok = this.allowed(socket.userId) && can(loadRoleAssignments(this.#db, socket.userId), permission, message.envId);
        allowedUsers.set(socket.userId, ok);
      }
      if (!ok) continue;
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // Closing: its onClose unregisters it.
      }
    }
  }

  revalidate(): void {
    for (const socket of [...this.#sockets.values()]) this.#check(socket);
  }

  revalidateUser(userId: string): void {
    for (const socket of [...this.#sockets.values()]) if (socket.userId === userId) this.#check(socket);
  }

  start(intervalMs = 30_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.revalidate(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Shutdown: close every socket; resolves once each close (exec cleanup included) has finished. */
  async closeAll(): Promise<void> {
    const sockets = [...this.#sockets.values()];
    this.#sockets.clear();
    await Promise.allSettled(sockets.map(async (socket) => socket.close(WS_CLOSE.serverShutdown, "server_shutdown")));
  }
}
