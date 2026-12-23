/**
 * What a server writes to its log about a failure: enough to find the cause
 * (type, code, stack), and never what was sent or stored. Used by the API and
 * by the UI server, so both write the same kind of entry.
 *
 * Messages are the risky part: parsers quote their input, URL errors the URL,
 * query errors the values. So a message is only kept when its kind is known to
 * carry none of that; otherwise it is withheld, and the stack still points at
 * the line that threw it.
 */

const MAX_CAUSES = 5;
const MAX_FRAMES = 15;
const MAX_MESSAGE = 500;

/** The JavaScript engine's own wording: names from the source code, no values. */
const ENGINE_MESSAGES = [
  /^Cannot (read|set) properties of (undefined|null)( \((reading|setting) '[A-Za-z_$][\w$]{0,39}'\))?$/,
  /^Cannot access '[\w$]{1,60}' before initialization$/,
  /^[\w$.()[\]]{1,120} is not (a function|a constructor|iterable|defined)$/,
  /^fetch failed$/,
  /^Maximum call stack size exceeded$/,
];

/** The messages of our own expected errors: written for the user, and already sent to them. */
const PUBLIC_ERRORS = new Set(["AppError"]);

function text(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function safeMessage(error: Error): string | null {
  const e = error as Error & { code?: unknown; syscall?: unknown; query?: unknown; params?: unknown };
  // Drizzle's wrapper: its message has the values too, the statement only has placeholders.
  if (typeof e.query === "string" && "params" in e) return `failed query: ${e.query}`;
  const known =
    PUBLIC_ERRORS.has(e.name) ||
    // SQLite names tables and columns, never values.
    (e.name === "SqliteError" && text(e.code, /^SQLITE_/) !== null) ||
    // Node's system errors: the call, and the path, host or port.
    (typeof e.syscall === "string" && text(e.code, /^E[A-Z0-9_]+$/) !== null) ||
    ENGINE_MESSAGES.some((pattern) => pattern.test(e.message));
  return known ? e.message : null;
}

/** Only the stack's own lines: the text above them repeats the message, which can span lines. */
function frames(error: Error): string[] {
  const stack = typeof error.stack === "string" ? error.stack : "";
  const at = error.message ? stack.indexOf(error.message) : -1;
  return (at === -1 ? stack : stack.slice(at + error.message.length))
    .split("\n")
    .filter((line) => /^\s+at \S.*$/.test(line))
    .slice(0, MAX_FRAMES)
    .map((line) => `    ${line.trim().slice(0, 400)}`);
}

function headline(error: unknown): string {
  if (!(error instanceof Error)) return `${error === null ? "null" : `a${/^[aeiou]/.test(typeof error) ? "n" : ""} ${typeof error}`} was thrown (value withheld)`;
  const code = text((error as { code?: unknown }).code, /^[A-Z][A-Z0-9_]{1,60}$/);
  const name = text(error.name, /^[\w$]{1,60}$/) ?? "Error";
  const message = safeMessage(error);
  return `${name}${code ? ` [${code}]` : ""}: ${message === null ? "message withheld" : message.replaceAll(/\s+/g, " ").slice(0, MAX_MESSAGE)}`;
}

/** An error and its causes, with their stacks, as lines for a log. */
export function describeError(error: unknown): string {
  const lines = [headline(error)];
  const seen = new Set<unknown>();
  for (let e = error; e instanceof Error && !seen.has(e) && seen.size < MAX_CAUSES; e = e.cause) {
    if (seen.size > 0) lines.push(`  caused by ${headline(e)}`);
    seen.add(e);
    lines.push(...frames(e));
    // One attempt per address (a refused connection to "localhost"): the reasons are inside.
    if (e instanceof AggregateError) for (const one of e.errors.slice(0, MAX_CAUSES)) lines.push(`    - ${headline(one)}`);
  }
  return lines.join("\n");
}

/**
 * A path as a pattern: plain words stay, anything else (ids, names, tokens)
 * becomes ":id". For addresses no route names, such as the UI's pages.
 */
export function pathPattern(path: string): string {
  const parts = path.split("?")[0]?.split("/") ?? [];
  const shown = parts.slice(0, 12).map((part) => (part === "" || /^_?[a-z]+(-[a-z0-9]+){0,4}$/.test(part) && part.length <= 40 ? part : ":id"));
  return `${shown.join("/")}${parts.length > 12 ? "/…" : ""}` || "/";
}
