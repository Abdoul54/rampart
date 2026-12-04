import { and, type Db, eq, gt, schema } from "@bulkhead/db";
import { can, type Permission, WS_CLOSE } from "@bulkhead/shared";
import { loadRoleAssignments } from "../session.ts";

export type SocketKind = "logs" | "exec" | "jobs";

export interface OpenSocket {
  id: string;
  kind: SocketKind;
  userId: string;
  sessionId: string;
  envId: string;
  permission: Permission;
  /**
   * Close the socket with an application close code and reason. May return a
   * promise for work that must finish first (an exec session kills its shell
   * and writes exec.ended).
   */
  close: (code: number, reason: "session_revoked" | "permission_revoked" | "server_shutdown") => void | Promise<void>;
}

export const SOCKET_CAPS: Record<SocketKind, number> = { logs: 10, exec: 3, jobs: 10 };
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

  get size(): number {
    return this.#sockets.size;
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
    if (!this.allowed(socket.userId) || !can(loadRoleAssignments(this.#db, socket.userId), socket.permission, socket.envId)) {
      socket.close(WS_CLOSE.permissionRevoked, "permission_revoked");
      this.#sockets.delete(socket.id);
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
