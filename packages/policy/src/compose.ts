import type { ComposeEnvVar, ComposePort, ComposeProject, ComposeService, ComposeVolume } from "./types.ts";

/**
 * Normalizes a parsed compose file (short or long syntax) into what the rules
 * read. It interpolates `${VAR}` itself, from the project's .env, so checks
 * don't need the compose CLI. Values stay in memory: nothing here ends up in
 * a violation's detail except names.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** `$$` is an escaped dollar; anything else starting with `$` is a reference. */
export function hasReference(value: string): boolean {
  return /\$[{A-Za-z_]/.test(value.replaceAll("$$", ""));
}

/** Compose-style interpolation: `$VAR`, `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:+alt}`, `${VAR+alt}`, `${VAR:?err}`, `$$`. */
export function interpolate(input: string, vars: Record<string, string>): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch !== "$") {
      out += ch;
      i++;
      continue;
    }
    const next = input[i + 1];
    if (next === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (next === "{") {
      let depth = 1;
      let j = i + 2;
      while (j < input.length && depth > 0) {
        if (input[j] === "{") depth++;
        else if (input[j] === "}") depth--;
        j++;
      }
      if (depth !== 0) {
        out += input.slice(i);
        break;
      }
      out += expand(input.slice(i + 2, j - 1), vars);
      i = j;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i + 1))?.[0];
    if (name) {
      out += vars[name] ?? "";
      i += 1 + name.length;
      continue;
    }
    out += "$";
    i++;
  }
  return out;
}

function expand(body: string, vars: Record<string, string>): string {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/.exec(body);
  if (!m?.[1]) return "";
  const value = vars[m[1]];
  const set = value !== undefined;
  const nonEmpty = set && value !== "";
  const arg = m[3] ?? "";
  switch (m[2]) {
    case ":-":
      return nonEmpty ? value : interpolate(arg, vars);
    case "-":
      return set ? value : interpolate(arg, vars);
    case ":+":
      return nonEmpty ? interpolate(arg, vars) : "";
    case "+":
      return set ? interpolate(arg, vars) : "";
    default:
      // Plain `${VAR}`, and `:?`/`?` (compose would fail; the check stays lenient).
      return value ?? "";
  }
}

function deepInterpolate(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") return interpolate(value, vars);
  if (Array.isArray(value)) return value.map((v) => deepInterpolate(v, vars));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepInterpolate(v, vars)]));
  return value;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
const bool = (v: unknown): boolean => v === true || (typeof v === "string" && /^(?:true|yes|1)$/i.test(v.trim()));
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const strings = (v: unknown): string[] => list(v).map(str).filter((s): s is string => s !== null);
/** A limit is set when it's present and not zero ("0", "0.0", 0). */
const limitSet = (v: unknown): boolean => {
  const s = str(v)?.trim();
  return !!s && !/^[0.]+$/.test(s);
};

/** `CAP_SYS_ADMIN`, `sys_admin` -> `SYS_ADMIN`. */
export function normalizeCapability(cap: string): string {
  return cap.trim().toUpperCase().replace(/^CAP_/, "");
}

export function parseShortVolume(spec: string): ComposeVolume {
  const parts = spec.split(":");
  if (parts.length === 1) return { type: "volume", source: null, target: spec, readOnly: false };
  const [source = "", target = "", mode = ""] = parts;
  return {
    type: /^[./~]/.test(source) ? "bind" : "volume",
    source,
    target,
    readOnly: mode.split(",").includes("ro"),
  };
}

function volumeOf(v: unknown): ComposeVolume | null {
  if (typeof v === "string") return parseShortVolume(v);
  if (!isObj(v)) return null;
  const type = str(v.type);
  return {
    type: type === "bind" || type === "volume" || type === "tmpfs" ? type : "other",
    source: str(v.source),
    target: str(v.target) ?? "",
    readOnly: bool(v.read_only),
  };
}

/** "5432", "8080:80", "127.0.0.1:5432:5432", "[::1]:5432:5432", "127.0.0.1::80", "8000-8010:8000-8010/tcp". */
export function parseShortPort(spec: string): ComposePort {
  let s = spec.trim().replace(/\/(?:tcp|udp|sctp)$/i, "");
  let hostIp: string | null = null;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    hostIp = s.slice(1, end);
    s = s.slice(end + 2);
  }
  const parts = s.split(":");
  let published: string | null = null;
  let target = parts.at(-1) ?? "";
  if (parts.length === 2) published = parts[0] ?? null;
  if (parts.length >= 3) {
    published = parts.at(-2) ?? null;
    hostIp = parts.slice(0, -2).join(":");
  }
  target = target.trim();
  return { target, published: published || null, hostIp: hostIp || null };
}

function portOf(p: unknown): ComposePort | null {
  if (typeof p === "number") return { target: String(p), published: null, hostIp: null };
  if (typeof p === "string") return parseShortPort(p);
  if (!isObj(p)) return null;
  const target = str(p.target);
  if (!target) return null;
  return { target, published: str(p.published) || null, hostIp: str(p.host_ip) || null };
}

function healthcheckOf(hc: unknown): ComposeService["healthcheck"] {
  if (!isObj(hc)) return "absent";
  const test = hc.test;
  if (bool(hc.disable) || test === "NONE" || (Array.isArray(test) && test[0] === "NONE")) return "disabled";
  return test === undefined || test === null ? "absent" : "defined";
}

/** Env vars from the raw (not interpolated) service, so literals and `${VAR}` can be told apart. */
function environmentOf(raw: Obj, envFiles: Record<string, string[]>): ComposeEnvVar[] {
  const vars = new Map<string, ComposeEnvVar>();
  for (const entry of list(raw.env_file)) {
    const path = isObj(entry) ? str(entry.path) : str(entry);
    if (!path) continue;
    for (const name of envFiles[path.replace(/^\.\//, "")] ?? []) vars.set(name, { name, source: "env_file", empty: false });
  }
  const add = (name: string, value: unknown) => {
    const text = value === null || value === undefined ? null : str(value) ?? (typeof value === "boolean" ? String(value) : null);
    if (text === null) vars.set(name, { name, source: "interpolated", empty: true });
    else if (hasReference(text)) vars.set(name, { name, source: "interpolated", empty: false });
    else vars.set(name, { name, source: "literal", empty: text === "" });
  };
  const env = raw.environment;
  if (isObj(env)) for (const [name, value] of Object.entries(env)) add(name, value);
  else
    for (const entry of strings(env)) {
      const eq = entry.indexOf("=");
      if (eq === -1) add(entry, null);
      else add(entry.slice(0, eq), entry.slice(eq + 1));
    }
  return [...vars.values()];
}

function labelsOf(v: unknown): Record<string, string> {
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, str(val) ?? String(val)]));
  return Object.fromEntries(
    strings(v).map((entry) => {
      const eq = entry.indexOf("=");
      return eq === -1 ? [entry, ""] : [entry.slice(0, eq), entry.slice(eq + 1)];
    }),
  );
}

export interface NormalizeOptions {
  project: string;
  /** Variables for interpolation: the project's .env. */
  env?: Record<string, string>;
  /** Names defined by each env_file, keyed by path (`.env`). */
  envFiles?: Record<string, string[]>;
}

export function normalizeService(name: string, raw: Obj, opts: Omit<NormalizeOptions, "project">): ComposeService {
  const s = deepInterpolate(raw, opts.env ?? {}) as Obj;
  const limits = isObj(s.deploy) && isObj(s.deploy.resources) && isObj(s.deploy.resources.limits) ? s.deploy.resources.limits : {};
  return {
    name,
    image: str(s.image),
    privileged: bool(s.privileged),
    user: str(s.user),
    networkMode: str(s.network_mode),
    pid: str(s.pid),
    ipc: str(s.ipc),
    capAdd: strings(s.cap_add).map(normalizeCapability),
    securityOpt: strings(s.security_opt),
    memoryLimit: limitSet(s.mem_limit) || limitSet(limits.memory),
    cpuLimit: limitSet(s.cpus) || limitSet(s.cpu_quota) || limitSet(s.cpuset) || limitSet(limits.cpus),
    healthcheck: healthcheckOf(s.healthcheck),
    readOnly: bool(s.read_only),
    volumes: list(s.volumes).map(volumeOf).filter((v): v is ComposeVolume => v !== null),
    ports: list(s.ports).map(portOf).filter((p): p is ComposePort => p !== null),
    environment: environmentOf(raw, opts.envFiles ?? {}),
    labels: labelsOf(s.labels),
  };
}

/** A parsed compose document (YAML already parsed, any shape) -> services the rules can read. */
export function normalizeCompose(raw: unknown, opts: NormalizeOptions): ComposeProject {
  const services = isObj(raw) && isObj(raw.services) ? raw.services : {};
  return {
    name: opts.project,
    services: Object.entries(services)
      .filter((entry): entry is [string, Obj] => isObj(entry[1]))
      .map(([name, svc]) => normalizeService(name, svc, opts)),
  };
}
