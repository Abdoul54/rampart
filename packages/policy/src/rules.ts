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
    summary: "The container runs with every barrier between it and the server switched off.",
    severity: "critical",
    category: "privileges",
    description: "If anyone takes over the app inside (through a bug or a stolen password), they control the whole server, not just this container: every other container, its data, and the host itself.",
    technical: "Privileged mode grants every Linux capability and every host device, with no seccomp or AppArmor confinement. Root in the container is effectively root on the host.",
    remediation: {
      text: "Remove `privileged: true`. If the app needed it for one thing, such as a GPU or a low port, grant only that one device or permission instead.",
      compose: "services:\n  app:\n    privileged: false\n    cap_add: [NET_BIND_SERVICE]  # only what it needs\n    devices:\n      - /dev/dri:/dev/dri       # only the device it uses",
    },
    checkContainer: (c) => (c.HostConfig.Privileged ? hit("Runs with --privileged") : null),
    checkCompose: (s) => (s.privileged ? hit("privileged: true") : null),
  },
  {
    id: "RP-C002",
    title: "Docker socket mounted",
    summary: "The container can control Docker on this server: start, stop and create any container.",
    severity: "critical",
    category: "isolation",
    description: "Controlling Docker is the same as being the server's administrator: whoever takes over this container can start a new one with the server's whole disk mounted, then read or change anything. Mounting the socket read-only doesn't prevent this.",
    technical: "The Docker API on /var/run/docker.sock is root-equivalent; `:ro` only stops the socket file being replaced, not API calls.",
    remediation: {
      text: "Remove the socket mount. If the app only needs to read what's running (a dashboard, a reverse proxy), put a socket proxy in between that allows just those read-only calls.",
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
    summary: "The container shares the server's network instead of having its own.",
    severity: "high",
    category: "isolation",
    description: "It can reach services meant to stay private to the server (admin panels, databases listening on localhost) and open any port. Whoever takes it over gets the server's place on the network.",
    technical: "Shares the host network namespace: every interface and localhost-bound service, and with NET_RAW or NET_ADMIN, traffic capture.",
    remediation: {
      text: "Remove `network_mode: host` and publish only the ports that must be reachable, ideally bound to 127.0.0.1 behind a reverse proxy.",
      compose: "services:\n  app:\n    # network_mode: host\n    ports:\n      - \"127.0.0.1:8080:8080\"",
    },
    checkContainer: (c) => (c.HostConfig.NetworkMode === "host" ? hit("network_mode: host") : null),
    checkCompose: (s) => (s.networkMode === "host" ? hit("network_mode: host") : null),
  },
  {
    id: "RP-C004",
    title: "Host PID namespace",
    summary: "The container can see every program running on the server.",
    severity: "high",
    category: "isolation",
    description: "It can read other programs' command lines, which often include passwords, and if it runs as root it can stop or tamper with them.",
    technical: "Shares the host PID namespace; as root or with SYS_PTRACE, signals and ptrace reach host processes.",
    remediation: {
      text: "Remove `pid: host`. A monitoring agent that genuinely needs it should get an accepted exception with the reason.",
      compose: "services:\n  app:\n    # pid: host",
    },
    checkContainer: (c) => (c.HostConfig.PidMode === "host" ? hit("pid: host") : null),
    checkCompose: (s) => (s.pid === "host" ? hit("pid: host") : null),
  },
  {
    id: "RP-C005",
    title: "Host IPC namespace",
    summary: "The container shares the server's inter-process memory.",
    severity: "medium",
    category: "isolation",
    description: "Programs on the server or in other containers that use shared memory can have it read or corrupted from this container.",
    technical: "Shares the host IPC namespace: System V shared memory, semaphores and message queues.",
    remediation: {
      text: "Remove `ipc: host`. If two containers need to share memory, share it between just those two (`ipc: shareable` on one, `ipc: service:<name>` on the other).",
      compose: "services:\n  app:\n    # ipc: host\n    ipc: private",
    },
    checkContainer: (c) => (c.HostConfig.IpcMode === "host" ? hit("ipc: host") : null),
    checkCompose: (s) => (s.ipc === "host" ? hit("ipc: host") : null),
  },
  {
    id: "RP-C006",
    title: "Dangerous capability added",
    summary: "The container was given a special permission that comes close to full control of the server.",
    severity: "high",
    category: "privileges",
    description: "Permissions like these let a program mount disks, reconfigure the network or change kernel settings. If the app is taken over, they are usually enough to break out of the container onto the server.",
    technical: `Dangerous capabilities: ${DANGEROUS_CAPABILITIES.join(", ")}. SYS_ADMIN alone allows mounting filesystems and, in many setups, escaping the container.`,
    remediation: {
      text: "Remove the permission (its `cap_add` entry). If the app really needs one, keep only that one and accept the risk here with the reason.",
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
    summary: "The container was given special permissions beyond Docker's defaults.",
    severity: "low",
    category: "privileges",
    description: "Each extra permission gives someone who takes over the app more to work with. They are often added once for debugging and never removed.",
    technical: "Capabilities beyond Docker's default set. Adding back a default capability after `cap_drop: [ALL]` isn't reported.",
    remediation: {
      text: "Check that each `cap_add` entry is still needed and remove the rest. Best: drop all permissions, then add back only what the app uses.",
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
    summary: "The app inside runs as the administrator user, root.",
    severity: "medium",
    category: "privileges",
    description: "If a bug lets someone run commands through the app, those commands run as root: they can change anything in the container, and they are one misconfiguration away from the server.",
    technical: "An image that starts as root and switches user before the app runs (gosu, su-exec, setpriv) passes: on running containers, Rampart checks the user the main process actually runs as.",
    remediation: {
      text: "Run it as a normal user: set `user:` in the compose file (or USER in the Dockerfile), and give that user the folders the app writes to. Many official images document a non-root user to use.",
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
    summary: "Nothing stops this container using all of the server's memory.",
    severity: "medium",
    category: "resources",
    description: "A memory leak, a traffic spike or an attack on this one app can take the memory every other container needs: the whole server slows down, or the system starts killing programs.",
    remediation: {
      text: "Set a memory limit somewhat above what the app normally uses (the container page shows its current memory).",
      compose: "services:\n  app:\n    mem_limit: 512m\n    # or: deploy.resources.limits.memory: 512M",
    },
    checkContainer: (c) => ((c.HostConfig.Memory ?? 0) > 0 ? null : hit("No memory limit")),
    checkCompose: (s) => (s.memoryLimit ? null : hit("No memory limit")),
  },
  {
    id: "RP-C010",
    title: "No CPU limit",
    summary: "Nothing stops this container using all of the server's processor time.",
    severity: "low",
    category: "resources",
    description: "When it gets busy, everything else on the server slows down with it.",
    remediation: {
      text: "Set a CPU limit sized to what the app needs, for example 1 CPU.",
      compose: 'services:\n  app:\n    cpus: "1.0"\n    # or: deploy.resources.limits.cpus: "1.0"',
    },
    checkContainer: (c) =>
      (c.HostConfig.NanoCpus ?? 0) > 0 || (c.HostConfig.CpuQuota ?? 0) > 0 || (c.HostConfig.CpusetCpus ?? "") !== "" ? null : hit("No CPU limit"),
    checkCompose: (s) => (s.cpuLimit ? null : hit("No CPU limit")),
  },
  {
    id: "RP-C011",
    title: "No healthcheck",
    summary: "Docker has no way to tell whether the app is actually working.",
    severity: "low",
    category: "reliability",
    description: "If the app hangs, Docker still reports it as running: nothing restarts it, and services that depend on it keep sending it requests.",
    remediation: {
      text: "Add a healthcheck that asks the app a real question, such as fetching a health URL, in the image (HEALTHCHECK) or in the compose file.",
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
    summary: "The app can change its own program files while it runs.",
    severity: "low",
    category: "filesystem",
    description: "Someone who takes over the app can replace its programs or leave tools behind. With a read-only filesystem they can only write where you allowed it, and a restart wipes everything else.",
    remediation: {
      text: "Set `read_only: true`, and give the folders the app does write to (temporary files, data, cache) a volume or a tmpfs.",
      compose: "services:\n  app:\n    read_only: true\n    tmpfs:\n      - /tmp\n    volumes:\n      - data:/var/lib/app",
    },
    checkContainer: (c) => (c.HostConfig.ReadonlyRootfs ? null : hit("Root filesystem is writable")),
    checkCompose: (s) => (s.readOnly ? null : hit("Root filesystem is writable")),
  },
  {
    id: "RP-C013",
    title: "Unpinned image tag",
    summary: "The image is `latest` or untagged, so the version that runs can change without anyone deciding to.",
    severity: "medium",
    category: "supply-chain",
    description: "The next pull or redeploy can quietly bring in a different version from the one you tested and scanned, with new bugs or new vulnerabilities.",
    remediation: {
      text: "Use a version tag (nginx:1.27.3), or a digest to lock the exact image.",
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
    summary: "A password, token or key is passed to the container as a plain environment variable.",
    severity: "high",
    category: "secrets",
    description: "Anyone who can view the container's settings can read it, it tends to end up in logs and error reports, and if it's written in the compose file it ends up in version control too.",
    technical: "A value written literally in the compose file is high; one that comes from the .env or interpolation is low.",
    remediation: {
      text: "Pass it as a Docker secret: a file the app reads, often through a *_FILE variable. At the least, move the value out of the compose file into the stack's .env, which Rampart never shows.",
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
    summary: "The container can see part of the server's own system folders.",
    severity: "high",
    category: "isolation",
    description: "These folders hold the server's configuration, passwords, kernel settings or devices. Whoever takes over the container can read them, or change them when the mount is writable.",
    technical: `Covers ${SENSITIVE_HOST_PATHS.join(", ")} and anything under them. Read-only mounts of /etc/localtime and /etc/timezone are allowed; the Docker socket is RP-C002.`,
    remediation: {
      text: "Mount only the specific file the app needs, read-only, or use a named volume instead of a server folder.",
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
    summary: "A built-in filter that blocks dangerous requests to the server's kernel is switched off.",
    severity: "high",
    category: "isolation",
    description: "Most ways of breaking out of a container rely on exactly the requests this filter blocks. Without it, a single bug in the app is much closer to a takeover of the server.",
    technical: "seccomp=unconfined or apparmor=unconfined removes the system-call and file-access confinement Docker applies by default.",
    remediation: {
      text: "Remove the `unconfined` option. If the app needs one blocked feature, use a custom profile that allows only that.",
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
    summary: "The database can be reached by anyone who can reach the server, not only by your apps.",
    severity: "medium",
    category: "network",
    description: "Databases are a favourite target: anyone on the network, or the internet for a public server, can try passwords against it. Docker's published ports also bypass firewalls such as ufw, so a firewall rule may not protect it.",
    technical: `Checked ports: ${Object.entries(DATABASE_PORTS)
      .map(([p, n]) => `${n} ${p}`)
      .join(", ")}.`,
    remediation: {
      text: "Remove the `ports:` entry: apps in the same stack reach the database by its service name anyway. If something on the server itself needs it, bind it to 127.0.0.1.",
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
    summary: "Programs inside the container are allowed to raise their own permissions.",
    severity: "low",
    category: "privileges",
    description: "Tools like su or sudo, if the image has them, can turn a foothold as a normal user into root inside the container.",
    technical: "Blocks privilege gain through setuid and setgid binaries. A daemon-wide default isn't visible per container, so Rampart asks for it on each one.",
    remediation: {
      text: "Add `no-new-privileges:true` under `security_opt`. It doesn't change how a normal app behaves.",
      compose: "services:\n  app:\n    security_opt:\n      - no-new-privileges:true",
    },
    checkContainer: (c) => ((c.HostConfig.SecurityOpt ?? []).some((o) => NO_NEW_PRIVILEGES.test(o)) ? null : hit("no-new-privileges isn't set")),
    checkCompose: (s) => (s.securityOpt.some((o) => NO_NEW_PRIVILEGES.test(o)) ? null : hit("no-new-privileges isn't set")),
  },
  // ---- Image rules, fed by scan results (the scanner computes the facts).
  {
    id: "RP-I001",
    title: "Critical vulnerabilities with a fix",
    summary: "The image contains software with critical, publicly known security holes, and fixed versions exist.",
    severity: "high",
    category: "supply-chain",
    description: "These are the holes attackers try first, and the cheapest serious risk to remove: a newer version of the image usually fixes them.",
    remediation: {
      text: "Update to a newer image tag that includes the fixes, or rebuild your own image on an updated base. The image's vulnerability page lists the fixed version of each package.",
      compose: "services:\n  app:\n    image: nginx:1.27.3  # a newer tag with the fixes\n    pull_policy: always",
    },
    checkImage: (f) => (f.criticalFixable.length ? hit(`${f.criticalFixable.length} critical: ${sample(f.criticalFixable)}`) : null),
  },
  {
    id: "RP-I002",
    title: "Critical vulnerabilities without a fix",
    summary: "The image contains software with critical, publicly known security holes that have no fix yet.",
    severity: "medium",
    category: "supply-chain",
    description: "There is nothing to upgrade to today, but the risk is real if the app actually uses the affected software.",
    remediation: {
      text: "Check whether the app uses the affected package. If not, a smaller base image without it removes the risk; otherwise accept it here with a reason and an expiry, so it comes back for review.",
      compose: "services:\n  app:\n    image: gcr.io/distroless/static-debian12  # fewer packages, fewer CVEs",
    },
    checkImage: (f) => (f.criticalUnfixed.length ? hit(`${f.criticalUnfixed.length} critical without a fix: ${sample(f.criticalUnfixed)}`) : null),
  },
  {
    id: "RP-I003",
    title: "High vulnerabilities with a fix",
    summary: "The image contains software with serious, publicly known security holes, and fixed versions exist.",
    severity: "medium",
    category: "supply-chain",
    description: "Like critical ones, these are well known, and an update removes them.",
    remediation: {
      text: "Update to a newer image tag, or rebuild on an updated base.",
      compose: "services:\n  app:\n    image: nginx:1.27.3  # a newer tag with the fixes",
    },
    checkImage: (f) => (f.highFixable.length ? hit(`${f.highFixable.length} high: ${sample(f.highFixable)}`) : null),
  },
  {
    id: "RP-I004",
    title: "Secret found in the image",
    summary: "A password, token or key was found inside the image's files.",
    severity: "critical",
    category: "secrets",
    description: "Anyone who can download the image can read it, and deleting the file in a later build step doesn't remove it from the image's history. Assume it has leaked.",
    technical: "Matched by Trivy's secret rules; the layer history keeps every file a build step added.",
    remediation: {
      text: "Change (rotate) the secret first. Then take it out of the build, pass it at runtime as a secret instead, and rebuild.",
      compose: "services:\n  app:\n    secrets:\n      - api_token  # mounted at runtime, not baked in\nsecrets:\n  api_token:\n    file: ./api_token.txt",
    },
    checkImage: (f) =>
      f.secrets.length ? hit(`${f.secrets.length} secret${f.secrets.length === 1 ? "" : "s"}: ${sample(f.secrets.map((s) => `${s.title} in ${s.path}`))}`) : null,
  },
];

export const RULES_BY_ID: ReadonlyMap<string, Rule> = new Map(RULES.map((r) => [r.id, r]));
