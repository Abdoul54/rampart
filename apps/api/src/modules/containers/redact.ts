import type { RedactableValue } from "@bulkhead/shared";

/**
 * Secret redaction for container config (CLAUDE.md rule 5). Pure functions.
 * Over-redaction is the safe failure mode: when in doubt, mask.
 */

export const MASK = "••••••";

const SECRET_WORDS = "password|passwd|secret|token|key|credential|private|auth|dsn|salt";
const SECRET_KEY = new RegExp(SECRET_WORDS, "i");

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** scheme://user:password@host -> scheme://user:••••••@host */
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s@/]+)(@)/gi;
/** Password=...; / Pwd=...; in connection strings (ADO.NET, ODBC, JDBC properties). */
const CONN_PASSWORD = /(^|[;\s])((?:password|pwd)\s*=\s*)([^;]*)/gi;
/** --password=x, --api-token x, -Dtrust.storePassword=x: flags whose name looks secret. */
const SECRET_FLAG = new RegExp(
  `(--?[A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*)(=|\\s+)("[^"]*"|'[^']*'|[^\\s"']+)`,
  "gi",
);
/** curl -u user:pass / --user user:pass */
const USER_PASS_FLAG = /((?:^|\s)(?:-u|--user)\s+[^\s:]+:)(\S+)/g;

/** Mask secrets embedded in a free-form string (values, args, shell commands). */
export function redactInline(input: string): RedactableValue {
  const value = input
    .replace(URL_PASSWORD, `$1${MASK}$3`)
    .replace(CONN_PASSWORD, (_m, lead: string, key: string, secret: string) =>
      secret.trim() === "" ? `${lead}${key}${secret}` : `${lead}${key}${MASK}`,
    )
    .replace(SECRET_FLAG, `$1$2${MASK}`)
    .replace(USER_PASS_FLAG, `$1${MASK}`);
  return { value, redacted: value !== input };
}

/** "NAME=value" -> masked when the name looks secret, else inline-redacted. */
export function redactEnvEntry(entry: string): RedactableValue & { name: string } {
  const eq = entry.indexOf("=");
  const name = eq === -1 ? entry : entry.slice(0, eq);
  const raw = eq === -1 ? "" : entry.slice(eq + 1);
  if (raw !== "" && isSecretKey(name)) return { name, value: MASK, redacted: true };
  return { name, ...redactInline(raw) };
}

/** Command arguments: `--password=x`, `--password x` (two args), and inline secrets. */
export function redactArgs(args: readonly string[]): RedactableValue[] {
  return args.map((arg, i) => {
    const prev = args[i - 1];
    if (prev && /^--?[A-Za-z0-9_.-]+$/.test(prev) && isSecretKey(prev) && !arg.startsWith("-")) {
      return { value: MASK, redacted: true };
    }
    return redactInline(arg);
  });
}

export function redactLabel(key: string, value: string): RedactableValue & { key: string } {
  if (value !== "" && isSecretKey(key)) return { key, value: MASK, redacted: true };
  return { key, ...redactInline(value) };
}

const ARG_KEYS = new Set(["Cmd", "Entrypoint", "Args", "Test"]);

function maskAll(node: unknown): unknown {
  if (typeof node === "string") return node === "" ? node : MASK;
  if (Array.isArray(node)) return node.map(maskAll);
  if (node && typeof node === "object") {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, maskAll(v)]));
  }
  return node;
}

function walk(node: unknown, key: string): unknown {
  if (typeof node === "string") {
    return node !== "" && isSecretKey(key) ? MASK : redactInline(node).value;
  }
  if (Array.isArray(node)) {
    if (key === "Env") {
      return node.map((entry) => {
        if (typeof entry !== "string") return walk(entry, key);
        const { name, value } = redactEnvEntry(entry);
        return entry.includes("=") ? `${name}=${value}` : name;
      });
    }
    if (ARG_KEYS.has(key) && node.every((a) => typeof a === "string")) {
      return redactArgs(node as string[]).map((a) => a.value);
    }
    return node.map((item) => walk(item, key));
  }
  if (node && typeof node === "object") {
    if (isSecretKey(key)) return maskAll(node);
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, k)]));
  }
  return node;
}

/**
 * Full `docker inspect` output with secrets masked: Env, Labels and any
 * secret-looking key anywhere (e.g. log driver options), plus Cmd,
 * Entrypoint, Args and Healthcheck.Test argument rules, plus inline secrets
 * (URL passwords, connection strings) in every string.
 */
export function redactInspect(raw: Record<string, unknown>): Record<string, unknown> {
  return walk(raw, "") as Record<string, unknown>;
}

/** k=v pairs inside a comma-separated option string (mount options: "addr=x,username=u,password=p"). */
const OPTION_PAIR = /(^|,)([^=,]+)=([^,]*)/g;

/**
 * Driver/mount options (volume `o`, network driver options). A secret-looking
 * key masks the whole value; inside comma-separated options each secret pair is masked.
 */
export function redactOption(key: string, value: string): RedactableValue & { key: string } {
  if (value !== "" && isSecretKey(key)) return { key, value: MASK, redacted: true };
  const masked = value.replace(OPTION_PAIR, (whole, lead: string, k: string, v: string) =>
    v !== "" && isSecretKey(k) ? `${lead}${k}=${MASK}` : whole,
  );
  const inline = redactInline(masked);
  return { key, value: inline.value, redacted: inline.value !== value };
}
