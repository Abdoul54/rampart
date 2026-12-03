import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeCompose } from "./compose.ts";
import { evaluateCompose, evaluateComposeService, evaluateContainer, subjectOf } from "./evaluate.ts";
import { RULES, RULES_BY_ID } from "./rules.ts";
import type { ComposeContext, ContainerInspect } from "./types.ts";

/** Real `docker inspect` output (Docker 29), trimmed to the fields the rules read. */
const fixture = (name: string): ContainerInspect =>
  JSON.parse(readFileSync(new URL(`./fixtures/inspect/${name}.json`, import.meta.url), "utf8")) as ContainerInspect;
const HARDENED = fixture("hardened");

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
/** The hardened container with some fields changed. */
function inspect(patch: DeepPartial<ContainerInspect>): ContainerInspect {
  const base = structuredClone(HARDENED);
  return {
    ...base,
    ...patch,
    Config: { ...base.Config, ...patch.Config },
    HostConfig: { ...base.HostConfig, ...patch.HostConfig },
  } as ContainerInspect;
}

const HARDENED_SERVICE = `
image: nginx:1.27.3
user: "1000:1000"
read_only: true
mem_limit: 256m
cpus: "0.5"
cap_drop: [ALL]
security_opt: [no-new-privileges:true]
healthcheck:
  test: ["CMD", "true"]
ports:
  - "127.0.0.1:5432:5432"
`;

/** The hardened service with YAML keys replaced (null removes a key). */
function service(patchYaml = "", opts: { env?: Record<string, string>; envFiles?: Record<string, string[]> } = {}) {
  const svc = { ...(parse(HARDENED_SERVICE) as Record<string, unknown>), ...((parse(patchYaml) as Record<string, unknown> | null) ?? {}) };
  for (const [k, v] of Object.entries(svc)) if (v === null) delete svc[k];
  const project = normalizeCompose({ services: { app: svc } }, { project: "shop", ...opts });
  const s = project.services[0];
  if (!s) throw new Error("no service");
  return { project, service: s };
}

function containerHit(id: string, c: ContainerInspect) {
  return evaluateContainer(c).find((r) => r.ruleId === id) ?? null;
}
function composeHit(id: string, patchYaml: string, ctx: ComposeContext = {}, opts: Parameters<typeof service>[1] = {}) {
  const { project, service: s } = service(patchYaml, opts);
  return evaluateComposeService(s, project, ctx).find((r) => r.ruleId === id) ?? null;
}

describe("baselines", () => {
  it("the hardened container and service pass every rule", () => {
    expect(evaluateContainer(HARDENED)).toEqual([]);
    const { project, service: s } = service();
    expect(evaluateComposeService(s, project)).toEqual([]);
  });

  it("every rule has an id, a remediation snippet, and at least one check", () => {
    const ids = RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of RULES) {
      expect(r.id).toMatch(r.checkImage ? /^BH-I\d{3}$/ : /^BH-C\d{3}$/);
      expect(r.remediation.compose).toContain("services:");
      expect(() => parse(r.remediation.compose)).not.toThrow();
      expect(r.checkContainer ?? r.checkCompose ?? r.checkImage).toBeTruthy();
    }
  });

  it("flags the real default and risky containers", () => {
    const ids = (c: ContainerInspect) => evaluateContainer(c).map((r) => r.ruleId);
    expect(ids(fixture("plain"))).toEqual(["BH-C008", "BH-C009", "BH-C010", "BH-C011", "BH-C012", "BH-C018"]);
    expect(ids(fixture("risky"))).toEqual(
      expect.arrayContaining(["BH-C001", "BH-C002", "BH-C003", "BH-C004", "BH-C005", "BH-C006", "BH-C013", "BH-C014", "BH-C015", "BH-C016"]),
    );
    expect(ids(fixture("risky"))).not.toContain("BH-C007"); // CHOWN is a default capability
    expect(ids(fixture("ports"))).toContain("BH-C017");
  });
});

describe("BH-C001 privileged", () => {
  it("container", () => {
    expect(containerHit("BH-C001", inspect({ HostConfig: { Privileged: true } }))?.severity).toBe("critical");
    expect(containerHit("BH-C001", HARDENED)).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C001", "privileged: true")?.detail).toBe("privileged: true");
    expect(composeHit("BH-C001", "privileged: false")).toBeNull();
  });
});

describe("BH-C002 docker socket", () => {
  it("container", () => {
    expect(containerHit("BH-C002", fixture("risky"))?.detail).toBe("Mounts /var/run/docker.sock");
    const other = inspect({ Mounts: [{ Type: "bind", Source: "/srv/app/data", Destination: "/data", RW: true }] });
    expect(containerHit("BH-C002", other)).toBeNull();
  });
  it("compose: read-only and /run paths count too", () => {
    expect(composeHit("BH-C002", "volumes: ['/var/run/docker.sock:/var/run/docker.sock:ro']")?.severity).toBe("critical");
    expect(composeHit("BH-C002", "volumes: [{type: bind, source: /run/docker.sock, target: /sock}]")).not.toBeNull();
    expect(composeHit("BH-C002", "volumes: ['./data:/data', 'db:/var/lib/db']")).toBeNull();
  });
});

describe("BH-C003 host network", () => {
  it("container", () => {
    expect(containerHit("BH-C003", inspect({ HostConfig: { NetworkMode: "host" } }))).not.toBeNull();
    expect(containerHit("BH-C003", inspect({ HostConfig: { NetworkMode: "bridge" } }))).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C003", "network_mode: host")).not.toBeNull();
    expect(composeHit("BH-C003", "network_mode: 'service:vpn'")).toBeNull();
  });
});

describe("BH-C004 host PID", () => {
  it("container", () => {
    expect(containerHit("BH-C004", inspect({ HostConfig: { PidMode: "host" } }))).not.toBeNull();
    expect(containerHit("BH-C004", inspect({ HostConfig: { PidMode: "" } }))).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C004", "pid: host")).not.toBeNull();
    expect(composeHit("BH-C004", "pid: 'service:app2'")).toBeNull();
  });
});

describe("BH-C005 host IPC", () => {
  it("container", () => {
    expect(containerHit("BH-C005", inspect({ HostConfig: { IpcMode: "host" } }))?.severity).toBe("medium");
    expect(containerHit("BH-C005", inspect({ HostConfig: { IpcMode: "private" } }))).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C005", "ipc: host")).not.toBeNull();
    expect(composeHit("BH-C005", "ipc: shareable")).toBeNull();
  });
});

describe("BH-C006 dangerous capabilities", () => {
  it("container: Docker 29 reports CAP_ prefixes", () => {
    expect(containerHit("BH-C006", fixture("risky"))?.detail).toBe("cap_add: SYS_ADMIN");
    expect(containerHit("BH-C006", inspect({ HostConfig: { CapAdd: ["CAP_NET_BIND_SERVICE"] } }))).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C006", "cap_add: [net_admin, ALL]")?.detail).toBe("cap_add: NET_ADMIN, ALL");
    expect(composeHit("BH-C006", "cap_add: [NET_BIND_SERVICE]")).toBeNull();
  });
});

describe("BH-C007 extra capabilities", () => {
  it("container", () => {
    expect(containerHit("BH-C007", inspect({ HostConfig: { CapAdd: ["CAP_SYS_NICE", "CAP_CHOWN"] } }))?.detail).toBe("cap_add: SYS_NICE");
    expect(containerHit("BH-C007", inspect({ HostConfig: { CapAdd: ["CAP_CHOWN", "CAP_SYS_ADMIN"] } }))).toBeNull();
  });
  it("compose: adding back a default after drop ALL is fine", () => {
    expect(composeHit("BH-C007", "cap_add: [IPC_LOCK]")?.severity).toBe("low");
    expect(composeHit("BH-C007", "cap_add: [NET_BIND_SERVICE, SETUID]")).toBeNull();
  });
});

describe("BH-C008 root", () => {
  it("container", () => {
    expect(containerHit("BH-C008", fixture("plain"))?.detail).toBe("No user set: the image runs as root");
    expect(containerHit("BH-C008", inspect({ Config: { User: "0:0" } }))?.detail).toBe("user: 0:0");
    expect(containerHit("BH-C008", inspect({ Config: { User: "root" } }))).not.toBeNull();
    expect(containerHit("BH-C008", inspect({ Config: { User: "1000:0" } }))).toBeNull();
    expect(containerHit("BH-C008", HARDENED)).toBeNull();
  });
  it("compose: explicit root, or no user and a known root image; unknown images aren't guessed", () => {
    expect(composeHit("BH-C008", "user: root")).not.toBeNull();
    expect(composeHit("BH-C008", "user: null", { images: { "nginx:1.27.3": { user: "", healthcheck: false } } })).not.toBeNull();
    expect(composeHit("BH-C008", "user: null", { images: { "nginx:1.27.3": { user: "nginx", healthcheck: false } } })).toBeNull();
    expect(composeHit("BH-C008", "user: null")).toBeNull();
    expect(composeHit("BH-C008", "user: '1000'")).toBeNull();
  });
});

describe("BH-C009 memory limit", () => {
  it("container", () => {
    expect(containerHit("BH-C009", inspect({ HostConfig: { Memory: 0 } }))).not.toBeNull();
    expect(containerHit("BH-C009", HARDENED)).toBeNull();
  });
  it("compose: mem_limit or deploy.resources", () => {
    expect(composeHit("BH-C009", "mem_limit: null")).not.toBeNull();
    expect(composeHit("BH-C009", "mem_limit: '0'")).not.toBeNull();
    expect(composeHit("BH-C009", "mem_limit: null\ndeploy: {resources: {limits: {memory: 512M}}}")).toBeNull();
  });
});

describe("BH-C010 CPU limit", () => {
  it("container: cpus, quota or cpuset", () => {
    expect(containerHit("BH-C010", inspect({ HostConfig: { NanoCpus: 0 } }))).not.toBeNull();
    expect(containerHit("BH-C010", inspect({ HostConfig: { NanoCpus: 0, CpusetCpus: "0,1" } }))).toBeNull();
    expect(containerHit("BH-C010", HARDENED)).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C010", "cpus: null")).not.toBeNull();
    expect(composeHit("BH-C010", "cpus: 0")).not.toBeNull();
    expect(composeHit("BH-C010", "cpus: null\ndeploy: {resources: {limits: {cpus: '0.25'}}}")).toBeNull();
  });
});

describe("BH-C011 healthcheck", () => {
  it("container: none, or disabled", () => {
    expect(containerHit("BH-C011", fixture("plain"))?.detail).toBe("No healthcheck");
    expect(containerHit("BH-C011", fixture("compose-web"))?.detail).toBe("Healthcheck disabled");
    expect(containerHit("BH-C011", HARDENED)).toBeNull();
  });
  it("compose: disabled, or absent with a known image without one", () => {
    expect(composeHit("BH-C011", "healthcheck: {disable: true}")?.detail).toBe("Healthcheck disabled");
    expect(composeHit("BH-C011", "healthcheck: null", { images: { "nginx:1.27.3": { user: "", healthcheck: false } } })).not.toBeNull();
    expect(composeHit("BH-C011", "healthcheck: null", { images: { "nginx:1.27.3": { user: "", healthcheck: true } } })).toBeNull();
    expect(composeHit("BH-C011", "healthcheck: null")).toBeNull();
  });
});

describe("BH-C012 read-only root filesystem", () => {
  it("container", () => {
    expect(containerHit("BH-C012", fixture("plain"))?.severity).toBe("low");
    expect(containerHit("BH-C012", HARDENED)).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C012", "read_only: false")).not.toBeNull();
    expect(composeHit("BH-C012", "read_only: true")).toBeNull();
  });
});

describe("BH-C013 unpinned tag", () => {
  it("container: latest and untagged; ids aren't judged", () => {
    expect(containerHit("BH-C013", fixture("risky"))?.detail).toBe("image: alpine:latest");
    expect(containerHit("BH-C013", inspect({ Config: { Image: "registry:5000/team/app" } }))).not.toBeNull();
    expect(containerHit("BH-C013", inspect({ Config: { Image: "registry:5000/team/app:2.1" } }))).toBeNull();
    expect(containerHit("BH-C013", inspect({ Config: { Image: `app@sha256:${"a".repeat(64)}` } }))).toBeNull();
    expect(containerHit("BH-C013", inspect({ Config: { Image: "sha256:0f49f331d921" } }))).toBeNull();
  });
  it("compose: after interpolation; build-only services skipped", () => {
    expect(composeHit("BH-C013", "image: nginx")).not.toBeNull();
    expect(composeHit("BH-C013", "image: 'nginx:${TAG:-latest}'")).not.toBeNull();
    expect(composeHit("BH-C013", "image: 'nginx:${TAG:-latest}'", {}, { env: { TAG: "1.27" } })).toBeNull();
    expect(composeHit("BH-C013", "image: null")).toBeNull();
  });
});

describe("BH-C014 secrets in env", () => {
  it("container: medium for containers outside compose", () => {
    const hitRisky = containerHit("BH-C014", fixture("risky"));
    expect(hitRisky).toEqual({ ruleId: "BH-C014", severity: "medium", detail: "Secret-named variables with a value: DB_PASSWORD" });
    expect(JSON.stringify(hitRisky)).not.toContain("=x"); // names only
    expect(containerHit("BH-C014", inspect({ Config: { Env: ["DB_PASSWORD_FILE=/run/secrets/db", "PUBLIC_KEY=abc", "AUTH_URL=http://x"] } }))).toBeNull();
  });
  it("container: compose-managed containers are left to the compose check", () => {
    expect(fixture("compose-web").Config.Env).toContain("APP_SECRET=literal");
    expect(containerHit("BH-C014", fixture("compose-web"))).toBeNull();
  });
  it("compose: high for a literal written in the file", () => {
    const hitLiteral = composeHit("BH-C014", "environment: {DB_PASSWORD: hunter2, API_TOKEN: '${API_TOKEN}'}");
    expect(hitLiteral?.severity).toBe("high");
    expect(hitLiteral?.detail).toBe("written in the compose file: DB_PASSWORD; from .env or interpolation: API_TOKEN");
    expect(JSON.stringify(hitLiteral)).not.toContain("hunter2");
  });
  it("compose: low when values come from .env or interpolation", () => {
    expect(composeHit("BH-C014", "environment: ['API_TOKEN=${API_TOKEN}']")?.severity).toBe("low");
    expect(composeHit("BH-C014", "env_file: .env", {}, { envFiles: { ".env": ["DB_PASSWORD", "PORT"] } })).toEqual({
      ruleId: "BH-C014",
      severity: "low",
      detail: "from .env or interpolation: DB_PASSWORD",
    });
  });
  it("compose: empty, pass-through and *_FILE variables pass", () => {
    expect(composeHit("BH-C014", "environment: ['DB_PASSWORD', 'API_TOKEN=', 'DB_PASSWORD_FILE=/run/secrets/db', 'PORT=5432']")).toBeNull();
    expect(composeHit("BH-C014", "environment: {PRICE: '$$5'}")).toBeNull();
  });
});

describe("BH-C015 sensitive host paths", () => {
  it("container", () => {
    expect(containerHit("BH-C015", fixture("risky"))?.detail).toBe("Mounts /etc (read-only)");
    const ok = inspect({
      Mounts: [
        { Type: "bind", Source: "/etc/localtime", Destination: "/etc/localtime", RW: false },
        { Type: "bind", Source: "/srv/etc", Destination: "/conf", RW: true },
        { Type: "volume", Source: "/var/lib/docker/volumes/x/_data", Destination: "/data", RW: true },
      ],
    });
    expect(containerHit("BH-C015", ok)).toBeNull();
  });
  it("compose: the listed roots and anything under them", () => {
    for (const path of ["/", "/etc", "/root/.ssh", "/proc", "/sys/fs/cgroup", "/var/run/dbus", "/run/user/1000", "/boot", "/dev/dri", "//etc/"]) {
      expect(composeHit("BH-C015", `volumes: ['${path}:/mnt']`), path).not.toBeNull();
    }
    expect(composeHit("BH-C015", "volumes: ['/etc/localtime:/etc/localtime']")).not.toBeNull(); // writable isn't allowed
    expect(composeHit("BH-C015", "volumes: ['/etc/localtime:/etc/localtime:ro', '/var/run/docker.sock:/s', './etc:/etc', '/srv/data:/data']")).toBeNull();
  });
});

describe("BH-C016 seccomp / apparmor unconfined", () => {
  it("container", () => {
    expect(containerHit("BH-C016", fixture("risky"))?.detail).toBe("security_opt: seccomp=unconfined, apparmor=unconfined");
    expect(containerHit("BH-C016", HARDENED)).toBeNull();
  });
  it("compose: both spellings", () => {
    expect(composeHit("BH-C016", "security_opt: ['seccomp:unconfined', 'no-new-privileges:true']")).not.toBeNull();
    expect(composeHit("BH-C016", "security_opt: ['apparmor=unconfined', 'no-new-privileges:true']")).not.toBeNull();
    expect(composeHit("BH-C016", "security_opt: ['seccomp=./profile.json', 'no-new-privileges:true']")).toBeNull();
  });
});

describe("BH-C017 database port on all interfaces", () => {
  it("container: empty or :: host IP, and publish-all", () => {
    expect(containerHit("BH-C017", fixture("ports"))?.detail).toBe(
      "PostgreSQL 5432 on 0.0.0.0:5432, Redis 6379 on [::]:6379, MySQL/MariaDB 3306 on 0.0.0.0:random port (publish all)",
    );
    expect(containerHit("BH-C017", HARDENED)).toBeNull(); // 127.0.0.1:5432
  });
  it("compose: short and long syntax, ranges; localhost passes", () => {
    expect(composeHit("BH-C017", "ports: ['5432:5432']")?.severity).toBe("medium");
    expect(composeHit("BH-C017", "ports: ['6379']")).not.toBeNull();
    expect(composeHit("BH-C017", "ports: ['0.0.0.0:3306:3306/tcp']")).not.toBeNull();
    expect(composeHit("BH-C017", "ports: ['[::]:27017:27017']")).not.toBeNull();
    expect(composeHit("BH-C017", "ports: ['9000-9300:9000-9300']")?.detail).toContain("Elasticsearch 9200");
    expect(composeHit("BH-C017", "ports: [{target: 1433, published: 1433}]")).not.toBeNull();
    expect(composeHit("BH-C017", "ports: ['${BIND:-0.0.0.0}:5984:5984']", {}, { env: { BIND: "127.0.0.1" } })).toBeNull();
    expect(composeHit("BH-C017", "ports: ['127.0.0.1:5432:5432', '[::1]:6379:6379', {target: 11211, host_ip: 127.0.0.1}, '8080:80']")).toBeNull();
  });
});

describe("BH-C018 no-new-privileges", () => {
  it("container", () => {
    expect(containerHit("BH-C018", fixture("plain"))).not.toBeNull();
    expect(containerHit("BH-C018", inspect({ HostConfig: { SecurityOpt: ["no-new-privileges=false"] } }))).not.toBeNull();
    expect(containerHit("BH-C018", HARDENED)).toBeNull();
  });
  it("compose", () => {
    expect(composeHit("BH-C018", "security_opt: null")).not.toBeNull();
    expect(composeHit("BH-C018", "security_opt: ['no-new-privileges']")).toBeNull();
    expect(composeHit("BH-C018", "security_opt: ['no-new-privileges=true']")).toBeNull();
  });
});

describe("subjects and project evaluation", () => {
  it("names compose containers by project/service and others by name, never by id", () => {
    expect(subjectOf(fixture("compose-web"))).toEqual({ type: "service", ref: "shop/web", project: "shop", service: "web" });
    expect(subjectOf(fixture("plain"))).toEqual({ type: "container", ref: "plain", project: null, service: null });
  });

  it("runtime-only evaluation keeps the rules that judge deployed stacks from their file", () => {
    const project = normalizeCompose(parse("services:\n  web:\n    image: nginx\n    environment:\n      APP_SECRET: literal\n"), { project: "shop" });
    const all = evaluateCompose(project);
    expect(all[0]?.results.map((r) => r.ruleId)).toContain("BH-C013");
    const runtime = evaluateCompose(project, {}, { runtimeOnly: true });
    expect(runtime).toEqual([
      { service: "web", subject: { type: "service", ref: "shop/web", project: "shop", service: "web" }, labels: {}, results: [{ ruleId: "BH-C014", severity: "high", detail: "written in the compose file: APP_SECRET" }] },
    ]);
    expect(RULES.filter((r) => r.composeAtRuntime).map((r) => r.id)).toEqual(["BH-C014"]);
    expect(RULES_BY_ID.get("BH-C014")?.severity).toBe("high");
  });
});
