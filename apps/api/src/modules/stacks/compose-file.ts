import type { StackIssue } from "@rampart/shared";
import { isMap, isScalar, isSeq, LineCounter, type Node, parseDocument, type YAMLMap } from "yaml";

/**
 * Static checks on a compose file, before `docker compose config` sees it.
 *
 * `docker compose` runs inside Rampart's own container, and compose reads
 * some files itself (client side): env_file, secret/config `file:`,
 * `include`, `extends.file`, build contexts, label files. A compose file
 * could otherwise make it read Rampart's database or auth secret and hand
 * them to a container. So every client-side file reference is refused,
 * except the stack's own `.env`. Absolute bind mounts are fine: the daemon
 * resolves those on its host.
 *
 * Relative bind sources (`./data`, `~/x`) are resolved by compose against the
 * stack's folder inside Rampart's container, a path that means nothing on
 * the Docker host: the daemon creates an empty folder there. On a local stack
 * that is a warning; on an agent's host, refused.
 */

/** The only env_file a stack may use: its own .env (written by Rampart). */
const ALLOWED_ENV_FILES = new Set([".env", "./.env"]);

/** Alias expansion cap: stops "billion laughs" documents. */
const MAX_ALIAS_COUNT = 100;

export interface ComposeFileCheck {
  issues: StackIssue[];
  /** Worth fixing, but compose will run it. */
  warnings: StackIssue[];
  services: string[];
  /** Image per service, when given as a plain string. */
  images: Record<string, string | null>;
}

export interface ComposeFileCheckOptions {
  /** The stack runs on an agent's host: relative bind sources are refused, not warned about. */
  agent?: boolean;
}

export function checkComposeFile(source: string, stackName: string, opts: ComposeFileCheckOptions = {}): ComposeFileCheck {
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { lineCounter, uniqueKeys: true, prettyErrors: false });
  const issues: StackIssue[] = [];
  const warnings: StackIssue[] = [];
  const services: string[] = [];
  const images: Record<string, string | null> = {};

  const lineOf = (offset: number | undefined) => (offset === undefined ? undefined : lineCounter.linePos(offset).line);
  const issue = (message: string, node?: Node | null | undefined) => {
    const line = lineOf(node?.range?.[0]);
    issues.push(line ? { message, line } : { message });
  };
  const warn = (message: string, node?: Node | null | undefined) => {
    const line = lineOf(node?.range?.[0]);
    warnings.push(line ? { message, line } : { message });
  };

  for (const error of doc.errors) {
    const line = lineOf(error.pos[0]);
    issues.push(line ? { message: error.message.split("\n")[0] ?? error.message, line } : { message: error.message });
  }
  if (issues.length) return { issues, warnings, services, images };

  // Expanding aliases is where a hostile document gets expensive.
  try {
    doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (error) {
    return { issues: [{ message: error instanceof Error ? error.message : "Invalid YAML" }], warnings, services, images };
  }

  const root = doc.contents;
  if (!isMap(root)) {
    issue("The compose file must be a mapping with a `services:` section", root);
    return { issues, warnings, services, images };
  }

  const get = (map: YAMLMap, key: string) => map.get(key, true) as Node | undefined;
  const keyNode = (map: YAMLMap, key: string) => map.items.find((p) => isScalar(p.key) && p.key.value === key)?.key as Node | undefined;

  const name = get(root, "name");
  if (name && !(isScalar(name) && name.value === stackName)) {
    issue(`Remove the top-level \`name:\`: the stack's name (${stackName}) is the project name`, name);
  }
  if (get(root, "include")) {
    issue("`include` isn't supported: it would read files from Rampart's own container", keyNode(root, "include"));
  }

  for (const section of ["secrets", "configs"] as const) {
    const entries = get(root, section);
    if (!isMap(entries)) continue;
    for (const pair of entries.items) {
      if (isMap(pair.value) && get(pair.value, "file")) {
        issue(
          `${section}.${String((pair.key as { value?: unknown })?.value)}: \`file:\` isn't supported (it would be read from Rampart's own container); use \`environment:\` or \`content:\``,
          get(pair.value, "file"),
        );
      }
    }
  }

  const serviceMap = get(root, "services");
  if (!isMap(serviceMap) || serviceMap.items.length === 0) {
    issue("Add at least one service under `services:`", serviceMap ?? root);
    return { issues, warnings, services, images };
  }

  for (const pair of serviceMap.items) {
    const serviceName = String((pair.key as { value?: unknown })?.value ?? "");
    services.push(serviceName);
    const svc = pair.value;
    if (!isMap(svc)) {
      issue(`services.${serviceName} must be a mapping`, pair.value as Node);
      continue;
    }
    const at = (key: string) => `services.${serviceName}.${key}`;

    const image = get(svc, "image");
    images[serviceName] = isScalar(image) && typeof image.value === "string" ? image.value : null;

    if (get(svc, "build")) {
      issue(`${at("build")}: building images isn't supported yet; use a published \`image:\``, keyNode(svc, "build"));
    } else if (!image) {
      issue(`services.${serviceName} needs an \`image:\``, pair.key as Node);
    }
    if (get(svc, "label_file")) issue(`${at("label_file")} isn't supported (read from Rampart's own container)`, keyNode(svc, "label_file"));
    if (get(svc, "provider")) issue(`${at("provider")} isn't supported: it runs a plugin inside Rampart`, keyNode(svc, "provider"));
    if (get(svc, "use_api_socket")) {
      issue(`${at("use_api_socket")} isn't supported: it would hand Rampart's Docker credentials to the container`, keyNode(svc, "use_api_socket"));
    }

    const ext = get(svc, "extends");
    if (isMap(ext) && get(ext, "file")) {
      issue(`${at("extends.file")} isn't supported; extend a service in this file instead`, get(ext, "file"));
    }

    const envFile = get(svc, "env_file");
    for (const [path, node] of envFileEntries(envFile)) {
      if (!(isScalar(node) && typeof node.value === "string" && ALLOWED_ENV_FILES.has(node.value))) {
        issue(`${at(`env_file${path}`)}: only the stack's own \`.env\` can be used (set its variables in the .env panel)`, node);
      }
    }

    for (const [path, node, source] of relativeBinds(get(svc, "volumes"))) {
      if (opts.agent) {
        issue(
          `${at(`volumes${path}`)}: the relative path \`${source}\` can't be used on an agent's host (it would point inside Rampart's container); use a named volume or an absolute path on that host`,
          node,
        );
      } else {
        warn(
          `${at(`volumes${path}`)}: the relative path \`${source}\` points inside Rampart's container, not at a folder you manage on the host; Docker will create an empty folder. Use a named volume or an absolute path`,
          node,
        );
      }
    }
  }

  return { issues, warnings, services, images };
}

/** env_file: a string, a list of strings, or a list of { path, required }. */
function envFileEntries(node: Node | undefined): [string, Node][] {
  if (!node) return [];
  if (isScalar(node)) return [["", node]];
  if (!isSeq(node)) return [["", node]];
  const out: [string, Node][] = [];
  node.items.forEach((item, i) => {
    const entry = item as Node;
    if (isMap(entry)) out.push([`[${i}].path`, (entry.get("path", true) as Node | undefined) ?? entry]);
    else out.push([`[${i}]`, entry]);
  });
  return out;
}

/** A bind source compose resolves against the project folder (or its home): `.`, `./x`, `../x`, `~`, `~/x`. */
function isRelativeSource(source: string): boolean {
  return source === "." || source === ".." || source.startsWith("./") || source.startsWith("../") || source === "~" || source.startsWith("~/");
}

/**
 * services.*.volumes entries whose source is a relative path: the short
 * syntax (`./data:/data[:ro]`) and the long one (`type: bind`, `source:`).
 */
function relativeBinds(node: Node | undefined): [string, Node, string][] {
  if (!isSeq(node)) return [];
  const out: [string, Node, string][] = [];
  node.items.forEach((item, i) => {
    const entry = item as Node;
    if (isScalar(entry) && typeof entry.value === "string") {
      const source = entry.value.split(":", 1)[0] ?? "";
      if (isRelativeSource(source)) out.push([`[${i}]`, entry, source]);
    } else if (isMap(entry)) {
      const type = entry.get("type", true) as Node | undefined;
      const source = entry.get("source", true) as Node | undefined;
      if (
        isScalar(type) &&
        type.value === "bind" &&
        isScalar(source) &&
        typeof source.value === "string" &&
        isRelativeSource(source.value)
      ) {
        out.push([`[${i}].source`, source, source.value]);
      }
    }
  });
  return out;
}
