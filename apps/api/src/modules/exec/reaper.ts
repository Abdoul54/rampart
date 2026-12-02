import type { Db } from "@bulkhead/db";
import { writeAudit } from "../audit/service.ts";
import { type DockerClients, withTimeout } from "../environments/docker.ts";
import type { EnvironmentService } from "../environments/service.ts";
import { isRootUser, killExecSession } from "./session.ts";
import { UUID } from "./wrapper.ts";

interface Orphan {
  env_id: string | null;
  target_ref: string | null;
  user_id: string | null;
  created_at: number;
  session: string | null;
  shell: string | null;
  user: string | null;
  name: string | null;
  image: string | null;
}

/**
 * After a crash or restart, shells from the previous process may still run:
 * Docker keeps exec processes alive when the attached stream drops. The audit
 * log knows which sessions never ended (exec.started without exec.ended), so
 * only those containers are checked; their marked processes are killed and
 * exec.ended is written with reason "api_restart". If Docker is unreachable
 * the session stays open and is retried on the next start.
 */
export async function reapOrphanedExecSessions(deps: {
  db: Db;
  environments: EnvironmentService;
  clients: DockerClients;
  now?: () => Date;
}): Promise<{ reaped: number; pending: number }> {
  const now = deps.now ?? (() => new Date());
  const orphans = deps.db.$client
    .prepare(
      `SELECT s.env_id, s.target_ref, s.user_id, s.created_at,
              json_extract(s.metadata, '$.session') AS session,
              json_extract(s.metadata, '$.shell') AS shell,
              json_extract(s.metadata, '$.user') AS user,
              json_extract(s.metadata, '$.name') AS name,
              json_extract(s.metadata, '$.image') AS image
         FROM audit_log s
        WHERE s.action = 'exec.started' AND s.outcome = 'success'
          AND json_extract(s.metadata, '$.session') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM audit_log e
             WHERE e.action = 'exec.ended'
               AND json_extract(e.metadata, '$.session') = json_extract(s.metadata, '$.session'))`,
    )
    .all() as Orphan[];

  let reaped = 0;
  let pending = 0;
  for (const o of orphans) {
    if (!o.session || !UUID.test(o.session)) continue;
    const ended = (cleaned: boolean | "container_gone" | "environment_removed") => {
      writeAudit(deps.db, {
        action: "exec.ended",
        userId: o.user_id,
        targetType: "container",
        targetRef: o.target_ref,
        envId: o.env_id,
        ip: null,
        metadata: {
          session: o.session,
          name: o.name,
          image: o.image,
          shell: o.shell,
          user: o.user,
          reason: "api_restart",
          exitCode: null,
          durationMs: now().getTime() - o.created_at,
          cleaned,
          outcome: "success",
        },
      });
      reaped += 1;
    };

    const env = o.env_id ? deps.environments.get(o.env_id) : undefined;
    if (!env || !o.target_ref) {
      ended("environment_removed");
      continue;
    }
    const container = deps.clients.get(env).getContainer(o.target_ref);
    let running: boolean;
    let defaultUser = "";
    try {
      const info = await withTimeout(container.inspect());
      running = (info.State as { Running?: boolean } | undefined)?.Running === true;
      defaultUser = (info.Config as { User?: string } | undefined)?.User ?? "";
    } catch (error) {
      if ((error as { statusCode?: unknown })?.statusCode === 404) {
        ended("container_gone");
      } else {
        pending += 1; // Docker unreachable: retry next start
      }
      continue;
    }
    if (!running) {
      ended("container_gone"); // a stopped container has no processes left
      continue;
    }
    const override = o.user && o.user !== "(container default)" ? o.user : undefined;
    const owner = isRootUser(override ?? defaultUser) ? undefined : { user: override };
    if (await killExecSession(container, null, o.session, owner)) ended(true);
    else pending += 1;
  }
  if (reaped || pending) {
    console.log(`[exec] startup reaper: ended ${reaped} orphaned terminal session(s), ${pending} left for the next start`);
  }
  return { reaped, pending };
}
