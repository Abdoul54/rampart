import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { hostname } from "node:os";
import type { DockerTarget } from "@rampart/tunnel";

/**
 * The container this agent runs in (Docker writes its id into the mount
 * table: /etc/hostname, /etc/hosts…), or null outside a container. Rampart
 * gives that container, and no look-alike, the documented exception for the
 * socket it mounts.
 */
export function selfContainerId(mountinfo?: string): string | null {
  if (mountinfo === undefined) {
    if (!existsSync("/.dockerenv")) return null;
    try {
      mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      return null;
    }
  }
  return /\/containers\/([0-9a-f]{64})\//.exec(mountinfo)?.[1] ?? null;
}

/** GET a small JSON document from Docker (no tunnel: the agent's own view). */
export function dockerGet<T>(docker: DockerTarget, path: string, timeoutMs = 5_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...docker, path, method: "GET", timeout: timeoutMs, headers: { host: "docker" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (body.length < 1024 * 1024) body += chunk;
      });
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 300) return reject(new Error(`Docker answered ${res.statusCode} to ${path}`));
        try {
          resolve(JSON.parse(body) as T);
        } catch (error) {
          reject(error as Error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`Docker didn't answer ${path} within ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  });
}

/** The Docker host's name (what an admin recognises), else this container's. */
export async function hostName(docker: DockerTarget): Promise<string> {
  try {
    const info = await dockerGet<{ Name?: unknown }>(docker, "/info");
    if (typeof info.Name === "string" && info.Name) return info.Name.slice(0, 253);
  } catch {
    // Docker unreachable now: the tunnel reports that to Rampart on its own.
  }
  return hostname().slice(0, 253);
}
