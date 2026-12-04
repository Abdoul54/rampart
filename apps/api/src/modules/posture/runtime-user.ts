import type { ContainerRuntime } from "@rampart/policy";
import { type DockerClient, withTimeout } from "../environments/docker.ts";

/**
 * The user a running container's main process (PID 1) actually runs as, for
 * RP-C008. Images that start as root and switch user before their workload
 * runs (Rampart's own two, gosu-style database images) are then judged by
 * what runs, not by what's configured.
 *
 * Read with `docker top <id> -o pid,user` (the daemon runs `ps` on the host;
 * BusyBox's ps, as in docker:dind, has no `uid` column) and matched to the
 * container's State.Pid. The answer is unknown (judge from the configuration)
 * when:
 * - the daemon remaps user namespaces and the container uses it: the host's ps
 *   shows container root as an unprivileged host uid;
 * - the container started less than SETTLE_MS ago: an entrypoint may not have
 *   dropped root yet, so a root answer isn't trusted (a non-root one is);
 * - top fails or the PID isn't listed (exited meanwhile, Windows daemons).
 *
 * Answers are cached per container start (id + StartedAt): the user of PID 1
 * can't change afterwards without a restart, which changes StartedAt.
 */
export const SETTLE_MS = 10_000;
const DAEMON_INFO_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 5_000;

export interface RuntimeInspect {
  Id: string;
  State?: { Running?: boolean | null; Pid?: number | null; StartedAt?: string | null } | null;
  HostConfig?: { UsernsMode?: string | null } | null;
}

export class MainProcessUsers {
  readonly #now: () => number;
  readonly #cache = new Map<string, string>();
  readonly #userns = new Map<string, { remapped: boolean; at: number }>();

  constructor(deps: { now?: () => number } = {}) {
    this.#now = deps.now ?? Date.now;
  }

  async observe(envId: string, client: DockerClient, inspect: RuntimeInspect): Promise<ContainerRuntime> {
    const state = inspect.State;
    if (!state?.Running || !state.Pid || !state.StartedAt) return {};
    if ((await this.#usernsRemapped(envId, client)) && inspect.HostConfig?.UsernsMode !== "host") return {};

    const key = `${inspect.Id}|${state.StartedAt}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined) return { mainProcessUser: cached };

    let user: string | null = null;
    try {
      const top = (await withTimeout(client.getContainer(inspect.Id).top({ ps_args: "-o pid,user" }))) as {
        Titles?: string[] | null;
        Processes?: string[][] | null;
      };
      const titles = (top.Titles ?? []).map((t) => t.trim().toUpperCase());
      const pidCol = titles.indexOf("PID");
      const userCol = titles.findIndex((t) => t === "USER" || t === "UID");
      const row = pidCol >= 0 && userCol >= 0 ? (top.Processes ?? []).find((p) => Number(p[pidCol]) === state.Pid) : undefined;
      user = row?.[userCol]?.trim() || null;
    } catch {
      return {};
    }
    if (!user) return {};

    const settled = this.#now() - Date.parse(state.StartedAt) >= SETTLE_MS;
    const root = user === "root" || user === "0";
    if (!settled && root) return {};
    if (settled) {
      if (this.#cache.size >= CACHE_LIMIT) this.#cache.clear();
      this.#cache.set(key, user);
    }
    return { mainProcessUser: user };
  }

  async #usernsRemapped(envId: string, client: DockerClient): Promise<boolean> {
    const known = this.#userns.get(envId);
    if (known && this.#now() - known.at < DAEMON_INFO_TTL_MS) return known.remapped;
    let remapped = true; // unknown: don't trust host uids
    try {
      const info = (await withTimeout(client.info())) as { SecurityOptions?: string[] | null };
      remapped = (info.SecurityOptions ?? []).some((o) => o.split(",").includes("name=userns"));
    } catch {
      return true;
    }
    this.#userns.set(envId, { remapped, at: this.#now() });
    return remapped;
  }
}
