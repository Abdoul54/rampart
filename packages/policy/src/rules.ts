import { normalizeCapability } from "./compose.ts";
import type { ComposeService, ContainerInspect, Rule, Severity, Violation } from "./types.ts";

// ---------------------------------------------------------------- helpers

const COMPOSE_PROJECT = "com.docker.compose.project";

export function isComposeManaged(inspect: ContainerInspect): boolean {
  return Boolean(inspect.Config.Labels?.[COMPOSE_PROJECT]);
}

/** "", "0", "root", "0:0", "root:staff" run as root. "1000:0" doesn't (root group only). */
export function isRootUser(user: string | null | undefined): boolean {
  const name = (user ?? "").trim().split(":")[0] ?? "";
  return name === "" || name === "0" || name === "root";
}

/** Names that hold secrets by convention: *_PASSWORD, *_SECRET, *_TOKEN, *_KEY (not *_FILE, not PUBLIC_KEY). */
export function isSecretEnvName(name: string): boolean {
  return /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY|APIKEY|CREDENTIALS?)$/i.test(name) && !/(?:^|_)PUBLIC_KEY$/i.test(name);
}

/** Tag of an image reference: null when there is none, "digest" when pinned, undefined for a bare image id. */
export function imageTag(ref: string): string | null | "digest" | undefined {
  if (/@sha256:[a-f0-9]{64}$/i.test(ref)) return "digest";
  if (/^(?:sha256:)?[a-f0-9]{12,64}$/i.test(ref)) return undefined;
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  const colon = last.lastIndexOf(":");
  return colon === -1 ? null : last.slice(colon + 1);
}

function normalizePath(path: string): string {
  const p = path.replace(/\/{2,}/g, "/");
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

export const isDockerSocket = (source: string): boolean => normalizePath(source).split("/").at(-1) === "docker.sock";

/** Host paths whose mount exposes the host (exact path or anything under it). */
export const SENSITIVE_HOST_PATHS = ["/", "/etc", "/root", "/proc", "/sys", "/var/run", "/run", "/boot", "/dev"] as const;
/** Read-only mounts of these files are routine (timezone) and allowed. */
export const READ_ONLY_ALLOWED = ["/etc/localtime", "/etc/timezone"] as const;

export function sensitiveHostPath(source: string, readOnly: boolean): string | null {
  const path = normalizePath(source);
  if (!path.startsWith("/") || isDockerSocket(path)) return null;
  if (readOnly && (READ_ONLY_ALLOWED as readonly string[]).includes(path)) return null;
  for (const root of SENSITIVE_HOST_PATHS) {
    if (root === "/" ? path === "/" : path === root || path.startsWith(`${root}/`)) return root;
  }
  return null;
}

/** Capabilities that amount to host-level power. */
export const DANGEROUS_CAPABILITIES = [
  "ALL",
  "SYS_ADMIN",
  "NET_ADMIN",
  "SYS_PTRACE",
  "SYS_MODULE",
  "SYS_RAWIO",
  "SYS_BOOT",
  "DAC_READ_SEARCH",
  "BPF",
  "PERFMON",
  "MAC_ADMIN",
  "MAC_OVERRIDE",
] as const;
/** Docker's default set: adding one back after `cap_drop: [ALL]` is good practice, not a finding. */
export const DEFAULT_CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FSETID",
  "FOWNER",
  "MKNOD",
  "NET_RAW",
  "SETGID",
  "SETUID",
  "SETFCAP",
  "SETPCAP",
  "NET_BIND_SERVICE",
  "SYS_CHROOT",
  "KILL",
  "AUDIT_WRITE",
] as const;

const isDangerousCap = (cap: string) => (DANGEROUS_CAPABILITIES as readonly string[]).includes(cap);
const isDefaultCap = (cap: string) => (DEFAULT_CAPABILITIES as readonly string[]).includes(cap);

export const DATABASE_PORTS: Record<number, string> = {
  5432: "PostgreSQL",
  3306: "MySQL/MariaDB",
  6379: "Redis",
  27017: "MongoDB",
  9200: "Elasticsearch",
  5984: "CouchDB",
  11211: "Memcached",
  1433: "SQL Server",
};

/** No host IP, 0.0.0.0 or :: means every interface. */
export const allInterfaces = (ip: string | null | undefined): boolean => !ip || ip === "0.0.0.0" || ip === "::" || ip === "[::]";

/** Database ports inside "5432", "5432/tcp" or a range "5000-6000". */
export function databasePortsIn(target: string): number[] {
  const m = /^(\d+)(?:-(\d+))?(?:\/\w+)?$/.exec(target.trim());
  if (!m) return [];
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  return Object.keys(DATABASE_PORTS)
    .map(Number)
    .filter((p) => p >= from && p <= to);
}

const describePort = (port: number, hostIp: string | null | undefined, hostPort: string | null | undefined) =>
  `${DATABASE_PORTS[port]} ${port} on ${hostIp && hostIp !== "" ? (hostIp.includes(":") ? `[${hostIp}]` : hostIp) : "0.0.0.0"}:${hostPort || "random port"}`;

const UNCONFINED = /^(seccomp|apparmor)[=:]unconfined$/i;
const NO_NEW_PRIVILEGES = /^no-new-privileges(?:[=:]true)?$/i;

const bindMounts = (inspect: ContainerInspect) =>
  (inspect.Mounts ?? []).filter((m) => m.Type === "bind" && m.Source).map((m) => ({ source: m.Source as string, readOnly: m.RW === false }));
const composeBinds = (s: ComposeService) =>
  s.volumes.filter((v) => v.type === "bind" && v.source).map((v) => ({ source: v.source as string, readOnly: v.readOnly }));

const list = (items: string[]) => items.join(", ");
/** The first few ids, then "+N more". */
const sample = (items: string[], n = 3) => (items.length > n ? `${items.slice(0, n).join(", ")} +${items.length - n} more` : items.join(", "));
const hit = (detail: string, severity?: Severity): Violation => (severity ? { detail, severity } : { detail });

// ---------------------------------------------------------------- rules

export const RULES: readonly Rule[] = [
  {
    id: "RP-C001",
    title: "Privileged container",
    severity: "critical",
    category: "privileges",
    description:
      "A privileged container gets every capability, every host device and no seccomp or AppArmor confinement. Root inside it is effectively root on the host.",
    remediation: {
      text: "Remove privileged mode. If the workload needs one specific power, add only that capability or device.",
      compose: "services:\n  app:\n    privileged: false\n    cap_add: [NET_BIND_SERVICE]  # only what it needs\n    devices:\n      - /dev/dri:/dev/dri       # only the device it uses",
    },
    checkContainer: (c) => (c.HostConfig.Privileged ? hit("Runs with --privileged") : null),
    checkCompose: (s) => (s.privileged ? hit("privileged: true") : null),
  },
  {
    id: "RP-C002",
    title: "Docker socket mounted",
    severity: "critical",
    category: "isolation",
    description:
      "Access to the Docker socket is root on the host: the container can start a privileged container that mounts /. Mounting it read-only doesn't help, the API stays fully usable.",
    remediation: {
      text: "Don't mount the socket. If the container needs to read Docker state, give it a socket proxy that only allows the API sections it uses.",
      compose:
        "services:\n  app:\n    environment:\n      DOCKER_HOST: tcp://socket-proxy:2375\n  socket-proxy:\n    image: tecnativa/docker-socket-proxy:v0.4.1\n    environment:\n      CONTAINERS: 1   # read-only sections only\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock:ro",
    },
    checkContainer: (c) => {
      const socks = bindMounts(c).filter((m) => isDockerSocket(m.source));
      return socks.length ? hit(`Mounts ${list(socks.map((m) => m.source))}`) : null;
    },
    checkCompose: (s) => {
      const socks = composeBinds(s).filter((m) => isDockerSocket(m.source));
      return socks.length ? hit(`Mounts ${list(socks.map((m) => m.source))}`) : null;
    },
  },
  {
    id: "RP-C003",
    title: "Host network",
    severity: "high",
    category: "isolation",
    description:
      "With the host network the container shares the host's interfaces: it can bind any host port, reach services listening on localhost and sniff traffic with the right capabilities.",
    remediation: {
      text: "Use a bridge network and publish only the ports that need to be reachable.",
      compose: "services:\n  app:\n    # network_mode: host\n    ports:\n      - \"127.0.0.1:8080:8080\"",
    },
    checkContainer: (c) => (c.HostConfig.NetworkMode === "host" ? hit("network_mode: host") : null),
    checkCompose: (s) => (s.networkMode === "host" ? hit("network_mode: host") : null),
  },
  {
    id: "RP-C004",
    title: "Host PID namespace",
    severity: "high",
    category: "isolation",
    description: "Sharing the host's PID namespace lets the container see every host process and, as root, signal or trace them.",
    remediation: {
      text: "Remove the host PID namespace. Monitoring agents that need it should run with a reviewed, accepted exception.",
      compose: "services:\n  app:\n    # pid: host",
    },
    checkContainer: (c) => (c.HostConfig.PidMode === "host" ? hit("pid: host") : null),
    checkCompose: (s) => (s.pid === "host" ? hit("pid: host") : null),
  },
  {
    id: "RP-C005",
    title: "Host IPC namespace",
    severity: "medium",
    category: "isolation",
    description: "Sharing the host's IPC namespace exposes host shared memory and semaphores to the container.",
    remediation: {
      text: "Remove the host IPC namespace. To share memory between containers, use `ipc: shareable` and `ipc: service:<name>`.",
      compose: "services:\n  app:\n    # ipc: host\n    ipc: private",
    },
    checkContainer: (c) => (c.HostConfig.IpcMode === "host" ? hit("ipc: host") : null),
    checkCompose: (s) => (s.ipc === "host" ? hit("ipc: host") : null),
  },
  {
    id: "RP-C006",
    title: "Dangerous capability added",
    severity: "high",
    category: "privileges",
    description: `Some capabilities amount to host-level power: ${DANGEROUS_CAPABILITIES.join(", ")}. SYS_ADMIN alone allows mounting filesystems and escaping in many setups.`,
    remediation: {
      text: "Drop the capability. If one is truly needed, keep only it and accept the risk with a reason.",
      compose: "services:\n  app:\n    cap_drop: [ALL]\n    cap_add: [NET_BIND_SERVICE]  # instead of SYS_ADMIN / NET_ADMIN",
    },
    checkContainer: (c) => {
      const caps = (c.HostConfig.CapAdd ?? []).map(normalizeCapability).filter(isDangerousCap);
      return caps.length ? hit(`cap_add: ${list(caps)}`) : null;
    },
    checkCompose: (s) => {
      const caps = s.capAdd.filter(isDangerousCap);
      return caps.length ? hit(`cap_add: ${list(caps)}`) : null;
    },
  },
  {
    id: "RP-C007",
    title: "Extra capability added",
    severity: "low",
    category: "privileges",
    description:
      "The container adds capabilities beyond Docker's default set. Adding back a default capability after dropping all is fine and isn't reported.",
    remediation: {
      text: "Check that each added capability is needed, and drop the others.",
      compose: "services:\n  app:\n    cap_drop: [ALL]\n    cap_add: [SYS_NICE]  # keep only what's needed",
    },
    checkContainer: (c) => {
      const caps = (c.HostConfig.CapAdd ?? []).map(normalizeCapability).filter((cap) => !isDangerousCap(cap) && !isDefaultCap(cap));
      return caps.length ? hit(`cap_add: ${list(caps)}`) : null;
    },
    checkCompose: (s) => {
      const caps = s.capAdd.filter((cap) => !isDangerousCap(cap) && !isDefaultCap(cap));
      return caps.length ? hit(`cap_add: ${list(caps)}`) : null;
    },
  },
  {
    id: "RP-C008",
    title: "Runs as root",
    severity: "medium",
    category: "privileges",
    description:
      "The main process runs as root. Any code execution bug then runs as root inside the container, one step away from the host if another control fails. An image that starts as root and switches to another user before its workload runs (gosu, su-exec, setpriv) passes: on running containers, Rampart checks the user the main process actually runs as.",
    remediation: {
      text: "Run as an unprivileged user, set in the image (USER) or in compose. Give it ownership of the paths it writes.",
      compose: 'services:\n  app:\n    user: "1000:1000"',
    },
    checkContainer: (c, runtime) => {
      const configured = isRootUser(c.Config.User);
      // What runs wins over what's configured, when it was observed.
      const observed = runtime.mainProcessUser?.trim();
      const root = observed ? isRootUser(observed) : configured;
      if (!root) return null;
      if (!configured) return hit(`user: ${c.Config.User}, but the main process runs as root`);
      return hit(c.Config.User ? `user: ${c.Config.User}` : "No user set: the image runs as root");
    },
    checkCompose: (s, _p, ctx) => {
      if (s.user !== null) return isRootUser(s.user) ? hit(`user: ${s.user}`) : null;
      const image = s.image ? ctx.images?.[s.image] : undefined;
      if (!image) return null; // unknown until the image is on the host: the container check catches it after deploy
      return isRootUser(image.user) ? hit("No user set: the image runs as root") : null;
    },
  },
  {
    id: "RP-C009",
    title: "No memory limit",
    severity: "medium",
    category: "resources",
    description: "Without a memory limit, one leaking or attacked container can exhaust the host's memory and take every other workload down.",
    remediation: {
      text: "Set a memory limit sized to the workload.",
      compose: "services:\n  app:\n    mem_limit: 512m\n    # or: deploy.resources.limits.memory: 512M",
    },
    checkContainer: (c) => ((c.HostConfig.Memory ?? 0) > 0 ? null : hit("No memory limit")),
    checkCompose: (s) => (s.memoryLimit ? null : hit("No memory limit")),
  },
  {
    id: "RP-C010",
    title: "No CPU limit",
    severity: "low",
    category: "resources",
    description: "Without a CPU limit, one busy container can starve the others on the host.",
    remediation: {
      text: "Set a CPU limit.",
      compose: 'services:\n  app:\n    cpus: "1.0"\n    # or: deploy.resources.limits.cpus: "1.0"',
    },
    checkContainer: (c) =>
      (c.HostConfig.NanoCpus ?? 0) > 0 || (c.HostConfig.CpuQuota ?? 0) > 0 || (c.HostConfig.CpusetCpus ?? "") !== "" ? null : hit("No CPU limit"),
    checkCompose: (s) => (s.cpuLimit ? null : hit("No CPU limit")),
  },
  {
    id: "RP-C011",
    title: "No healthcheck",
    severity: "low",
    category: "reliability",
    description: "Without a healthcheck, Docker reports a hung process as running, and restarts or dependent services can't react to it.",
    remediation: {
      text: "Add a healthcheck that exercises the service, in the image (HEALTHCHECK) or in compose.",
      compose:
        'services:\n  app:\n    healthcheck:\n      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:8080/health"]\n      interval: 30s\n      timeout: 5s\n      retries: 3',
    },
    checkContainer: (c) => {
      const test = c.Config.Healthcheck?.Test ?? [];
      if (test[0] === "NONE") return hit("Healthcheck disabled");
      return test.length ? null : hit("No healthcheck");
    },
    checkCompose: (s, _p, ctx) => {
      if (s.healthcheck === "disabled") return hit("Healthcheck disabled");
      if (s.healthcheck === "defined") return null;
      const image = s.image ? ctx.images?.[s.image] : undefined;
      if (!image) return null; // the image may define one: checked after deploy
      return image.healthcheck ? null : hit("No healthcheck");
    },
  },
  {
    id: "RP-C012",
    title: "Writable root filesystem",
    severity: "low",
    category: "filesystem",
    description: "A writable root filesystem lets an intruder modify binaries and drop tools. A read-only one, with volumes or tmpfs for the paths that change, limits that.",
    remediation: {
      text: "Make the root filesystem read-only, and give writable paths a volume or tmpfs.",
      compose: "services:\n  app:\n    read_only: true\n    tmpfs:\n      - /tmp\n    volumes:\n      - data:/var/lib/app",
    },
    checkContainer: (c) => (c.HostConfig.ReadonlyRootfs ? null : hit("Root filesystem is writable")),
    checkCompose: (s) => (s.readOnly ? null : hit("Root filesystem is writable")),
  },
  {
    id: "RP-C013",
    title: "Unpinned image tag",
    severity: "medium",
    category: "supply-chain",
    description:
      "`latest`, or no tag at all, changes under you: a redeploy can pull a different image than the one you reviewed and scanned.",
    remediation: {
      text: "Pin a version tag, or a digest for full reproducibility.",
      compose: "services:\n  app:\n    image: nginx:1.27.3\n    # or: nginx@sha256:<digest>",
    },
    checkContainer: (c) => {
      const ref = c.Config.Image ?? "";
      const tag = imageTag(ref);
      return tag === null || tag === "latest" ? hit(`image: ${ref}`) : null;
    },
    checkCompose: (s) => {
      if (!s.image) return null;
      const tag = imageTag(s.image);
      return tag === null || tag === "latest" ? hit(`image: ${s.image}`) : null;
    },
  },
  {
    id: "RP-C014",
    title: "Secret in an environment variable",
    severity: "high",
    category: "secrets",
    description:
      "Environment variables are visible to anyone who can inspect the container, and often end up in logs and crash reports. A secret written literally in a compose file also ends up in version control.",
    remediation: {
      text: "Use Docker secrets, mounted as files, and the image's *_FILE variables. At minimum, move the value out of the compose file into the stack's .env.",
      compose:
        "services:\n  db:\n    environment:\n      POSTGRES_PASSWORD_FILE: /run/secrets/db_password\n    secrets: [db_password]\nsecrets:\n  db_password:\n    environment: DB_PASSWORD  # from the stack's .env",
    },
    composeAtRuntime: true,
    // Compose-managed containers are judged from their compose file, which knows where a value came from.
    checkContainer: (c) => {
      if (isComposeManaged(c)) return null;
      const names = (c.Config.Env ?? [])
        .map((entry) => {
          const eq = entry.indexOf("=");
          return eq > 0 && eq < entry.length - 1 ? entry.slice(0, eq) : null;
        })
        .filter((name): name is string => name !== null && isSecretEnvName(name));
      return names.length ? hit(`Secret-named variables with a value: ${list(names)}`, "medium") : null;
    },
    checkCompose: (s) => {
      const vars = s.environment.filter((v) => !v.empty && isSecretEnvName(v.name));
      if (!vars.length) return null;
      const literal = vars.filter((v) => v.source === "literal").map((v) => v.name);
      const indirect = vars.filter((v) => v.source !== "literal").map((v) => v.name);
      const parts = [literal.length ? `written in the compose file: ${list(literal)}` : "", indirect.length ? `from .env or interpolation: ${list(indirect)}` : ""];
      return hit(parts.filter(Boolean).join("; "), literal.length ? "high" : "low");
    },
  },
  {
    id: "RP-C015",
    title: "Sensitive host path mounted",
    severity: "high",
    category: "isolation",
    description: `Mounting ${SENSITIVE_HOST_PATHS.join(", ")} (or anything under them) exposes the host's configuration, credentials, kernel interfaces or devices. Read-only mounts of /etc/localtime and /etc/timezone are allowed; the Docker socket is RP-C002.`,
    remediation: {
      text: "Mount only the specific files the container needs, read-only, or use a named volume.",
      compose: "services:\n  app:\n    volumes:\n      # - /etc:/host-etc\n      - /etc/localtime:/etc/localtime:ro\n      - app-config:/etc/app",
    },
    checkContainer: (c) => {
      const hits = bindMounts(c).filter((m) => sensitiveHostPath(m.source, m.readOnly));
      return hits.length ? hit(`Mounts ${list(hits.map((m) => `${m.source}${m.readOnly ? " (read-only)" : ""}`))}`) : null;
    },
    checkCompose: (s) => {
      const hits = composeBinds(s).filter((m) => sensitiveHostPath(m.source, m.readOnly));
      return hits.length ? hit(`Mounts ${list(hits.map((m) => `${m.source}${m.readOnly ? " (read-only)" : ""}`))}`) : null;
    },
  },
  {
    id: "RP-C016",
    title: "Seccomp or AppArmor disabled",
    severity: "high",
    category: "isolation",
    description:
      "Seccomp and AppArmor block the system calls and file accesses that most container escapes rely on. Running unconfined removes that layer.",
    remediation: {
      text: "Remove the unconfined option. If one system call is missing, use a custom seccomp profile that allows only it.",
      compose: "services:\n  app:\n    security_opt:\n      # - seccomp=unconfined\n      - seccomp=./seccomp.json\n      - no-new-privileges:true",
    },
    checkContainer: (c) => {
      const opts = (c.HostConfig.SecurityOpt ?? []).filter((o) => UNCONFINED.test(o));
      return opts.length ? hit(`security_opt: ${list(opts)}`) : null;
    },
    checkCompose: (s) => {
      const opts = s.securityOpt.filter((o) => UNCONFINED.test(o));
      return opts.length ? hit(`security_opt: ${list(opts)}`) : null;
    },
  },
  {
    id: "RP-C017",
    title: "Database port on all interfaces",
    severity: "medium",
    category: "network",
    description: `A database port (${Object.entries(DATABASE_PORTS)
      .map(([p, n]) => `${n} ${p}`)
      .join(", ")}) is published on every host interface, so anyone who can reach the host can try it. Docker's published ports also bypass host firewalls such as ufw.`,
    remediation: {
      text: "Don't publish database ports: services on the same network reach them by name. If the host needs access, bind to 127.0.0.1.",
      compose: 'services:\n  db:\n    ports:\n      - "127.0.0.1:5432:5432"',
    },
    checkContainer: (c) => {
      const found: string[] = [];
      const seen = new Set<number>();
      for (const [key, bindings] of Object.entries(c.HostConfig.PortBindings ?? {})) {
        for (const port of databasePortsIn(key)) {
          for (const b of bindings ?? []) {
            if (!allInterfaces(b.HostIp)) continue;
            found.push(describePort(port, b.HostIp, b.HostPort));
            seen.add(port);
          }
        }
      }
      if (c.HostConfig.PublishAllPorts) {
        for (const port of Object.keys(c.Config.ExposedPorts ?? {}).flatMap(databasePortsIn)) {
          if (!seen.has(port)) found.push(`${describePort(port, null, null)} (publish all)`);
        }
      }
      return found.length ? hit(list(found)) : null;
    },
    checkCompose: (s) => {
      const found = s.ports.flatMap((p) => (allInterfaces(p.hostIp) ? databasePortsIn(p.target).map((port) => describePort(port, p.hostIp, p.published)) : []));
      return found.length ? hit(list(found)) : null;
    },
  },
  {
    id: "RP-C018",
    title: "no-new-privileges not set",
    severity: "low",
    category: "privileges",
    description:
      "Without no-new-privileges, a process can gain privileges through setuid binaries (su, sudo, ping…) inside the container. A daemon-wide default isn't visible per container, so set it on each one.",
    remediation: {
      text: "Set no-new-privileges.",
      compose: "services:\n  app:\n    security_opt:\n      - no-new-privileges:true",
    },
    checkContainer: (c) => ((c.HostConfig.SecurityOpt ?? []).some((o) => NO_NEW_PRIVILEGES.test(o)) ? null : hit("no-new-privileges isn't set")),
    checkCompose: (s) => (s.securityOpt.some((o) => NO_NEW_PRIVILEGES.test(o)) ? null : hit("no-new-privileges isn't set")),
  },
  // ---- Image rules, fed by scan results (the scanner computes the facts).
  {
    id: "RP-I001",
    title: "Critical vulnerabilities with a fix",
    severity: "high",
    category: "supply-chain",
    description:
      "The image has critical vulnerabilities that already have a fixed package version. These are the cheapest serious risks to remove: rebuild or update the image.",
    remediation: {
      text: "Update to an image tag that includes the fixed packages, or rebuild your image on an updated base and upgrade the packages.",
      compose: "services:\n  app:\n    image: nginx:1.27.3  # a newer tag with the fixes\n    pull_policy: always",
    },
    checkImage: (f) => (f.criticalFixable.length ? hit(`${f.criticalFixable.length} critical: ${sample(f.criticalFixable)}`) : null),
  },
  {
    id: "RP-I002",
    title: "Critical vulnerabilities without a fix",
    severity: "medium",
    category: "supply-chain",
    description:
      "The image has critical vulnerabilities with no fixed version yet. Nothing to upgrade today, but check whether the affected package is reachable, and consider a smaller base image without it.",
    remediation: {
      text: "Check if the vulnerable package is used; switch to a minimal or distroless base that doesn't ship it, or accept the CVE with a reason until a fix exists.",
      compose: "services:\n  app:\n    image: gcr.io/distroless/static-debian12  # fewer packages, fewer CVEs",
    },
    checkImage: (f) => (f.criticalUnfixed.length ? hit(`${f.criticalUnfixed.length} critical without a fix: ${sample(f.criticalUnfixed)}`) : null),
  },
  {
    id: "RP-I003",
    title: "High vulnerabilities with a fix",
    severity: "medium",
    category: "supply-chain",
    description: "The image has high-severity vulnerabilities with a fixed package version available.",
    remediation: {
      text: "Update to an image tag that includes the fixed packages, or rebuild on an updated base.",
      compose: "services:\n  app:\n    image: nginx:1.27.3  # a newer tag with the fixes",
    },
    checkImage: (f) => (f.highFixable.length ? hit(`${f.highFixable.length} high: ${sample(f.highFixable)}`) : null),
  },
  {
    id: "RP-I004",
    title: "Secret found in the image",
    severity: "critical",
    category: "secrets",
    description:
      "A file in the image matches a secret pattern (a token, key or password). Anyone who can pull the image can read it, and it stays in the layer history even if a later layer deletes the file. Treat it as leaked.",
    remediation: {
      text: "Rotate the secret, remove it from the build (use build secrets or runtime secrets instead) and rebuild. Deleting it in a later layer isn't enough.",
      compose: "services:\n  app:\n    secrets:\n      - api_token  # mounted at runtime, not baked in\nsecrets:\n  api_token:\n    file: ./api_token.txt",
    },
    checkImage: (f) =>
      f.secrets.length ? hit(`${f.secrets.length} secret${f.secrets.length === 1 ? "" : "s"}: ${sample(f.secrets.map((s) => `${s.title} in ${s.path}`))}`) : null,
  },
];

export const RULES_BY_ID: ReadonlyMap<string, Rule> = new Map(RULES.map((r) => [r.id, r]));
