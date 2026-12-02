import { MASK, redactEnvEntry, redactInline } from "../containers/redact.ts";

/**
 * `docker compose` reports errors after interpolation, so a stack's .env
 * values can appear in its output ("invalid containerPort: <value>"). The .env
 * is write-only, so before a compose line or error leaves the server it goes
 * through this scrubber. It masks values the same way container env is
 * masked: the whole value when the name looks secret or the value carries an
 * inline secret (URL password, Password=…). Then it runs the inline redaction
 * on the whole line.
 */

/** Below this length (or for booleans) a value is too common to mask everywhere. */
const MIN_LENGTH = 4;
const TRIVIAL = /^(?:true|false|yes|no|on|off|null)$/i;

/** KEY=value pairs of a .env text, with quotes and trailing comments removed like compose does. */
export function envFileEntries(text: string): { name: string; value: string }[] {
  const entries: { name: string; value: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m?.[1]) continue;
    let value = m[2] ?? "";
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    entries.push({ name: m[1], value });
  }
  return entries;
}

/** Secret values of a .env, longest first so a value containing another is masked whole. */
export function envSecretValues(text: string | null): string[] {
  if (!text) return [];
  const values = new Set<string>();
  for (const { name, value } of envFileEntries(text)) {
    if (value.length < MIN_LENGTH || TRIVIAL.test(value)) continue;
    if (redactEnvEntry(`${name}=${value}`).redacted) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export type Scrub = (text: string) => string;

export function envScrubber(envText: string | null): Scrub {
  const secrets = envSecretValues(envText);
  return (text) => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join(MASK);
    return redactInline(out).value;
  };
}
