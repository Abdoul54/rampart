import type { ImageDetail, ImageSummary, ResourceUser } from "@bulkhead/shared";
import { redactArgs, redactEnvEntry, redactInline, redactLabel } from "../containers/redact.ts";

export {
  imageIdSchema,
  imagePruneQuerySchema,
  pruneImagesSchema,
  pullImageSchema,
  removeImageSchema,
} from "@bulkhead/shared";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const strings = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === "string");

/** Unix seconds (list, history) or an RFC 3339 string (inspect). */
function time(v: unknown): string | null {
  if (typeof v === "number" && v > 0) return new Date(v * 1000).toISOString();
  const s = str(v);
  return !s || s.startsWith("0001-01-01") ? null : s;
}

export const shortImageId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);

/** List or inspect JSON -> summary. `users` come from the container list. */
export function toImageSummary(raw: Json, users: ResourceUser[], isSelf: boolean): ImageSummary {
  const id = str(raw.Id);
  const tags = strings(raw.RepoTags).filter((t) => t !== "<none>:<none>");
  return {
    id,
    shortId: shortImageId(id),
    tags,
    digests: strings(raw.RepoDigests).filter((d) => !d.startsWith("<none>@")),
    size: num(raw.Size),
    created: time(raw.Created),
    containers: users.length,
    runningContainers: users.filter((u) => u.state === "running").length,
    dangling: tags.length === 0,
    isSelf,
  };
}

export function toImageDetail(inspect: Json, history: Json[], users: ResourceUser[], isSelf: boolean): ImageDetail {
  const config = obj(inspect.Config);
  const labels = obj(config.Labels);
  return {
    ...toImageSummary(inspect, users, isSelf),
    os: str(inspect.Os),
    architecture: [str(inspect.Architecture), str(inspect.Variant)].filter(Boolean).join("/"),
    user: str(config.User),
    workingDir: str(config.WorkingDir),
    exposedPorts: Object.keys(obj(config.ExposedPorts)).sort(),
    entrypoint: redactArgs(strings(config.Entrypoint)),
    command: redactArgs(strings(config.Cmd)),
    env: strings(config.Env).map(redactEnvEntry),
    labels: Object.entries(labels)
      .map(([k, v]) => redactLabel(k, str(v)))
      .sort((a, b) => a.key.localeCompare(b.key)),
    // Build commands can carry secrets (ARG/ENV values, curl -u ...).
    history: history.map((h) => ({
      created: time(h.Created),
      createdBy: redactInline(str(h.CreatedBy)),
      size: num(h.Size),
      comment: str(h.Comment),
    })),
    usedBy: users,
  };
}

const MB = 1024 * 1024;
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} kB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
}

/** Statuses printed as they happen; the noisy ones are folded into a periodic summary. */
const QUIET = new Set(["Downloading", "Extracting", "Waiting", "Verifying Checksum"]);

/**
 * Folds Docker's pull progress (one JSON event per line, many per second)
 * into readable lines: each layer's milestones, plus a download summary at
 * most every `everyMs`.
 */
export class PullProgress {
  readonly #line: (text: string) => void;
  readonly #now: () => number;
  readonly #everyMs: number;
  readonly #layers = new Map<string, { current: number; total: number }>();
  #lastSummary = 0;
  error: string | null = null;
  digest: string | null = null;

  constructor(line: (text: string) => void, opts: { now?: () => number; everyMs?: number } = {}) {
    this.#line = line;
    this.#now = opts.now ?? Date.now;
    this.#everyMs = opts.everyMs ?? 2000;
  }

  event(e: Json): void {
    const error = str(e.error) || str(obj(e.errorDetail).message);
    if (error) {
      this.error = error.slice(0, 500);
      this.#line(`error: ${this.error}`);
      return;
    }
    const status = str(e.status);
    const id = str(e.id);
    const digest = /^Digest: (sha256:[a-f0-9]{64})$/.exec(status)?.[1];
    if (digest) this.digest = digest;
    if (!id) {
      if (status) this.#line(status);
      return;
    }
    if (status === "Downloading") {
      const d = obj(e.progressDetail);
      this.#layers.set(id, { current: num(d.current), total: num(d.total) });
      this.#summary();
      return;
    }
    if (status === "Download complete") {
      const layer = this.#layers.get(id);
      if (layer) layer.current = layer.total;
    }
    if (!QUIET.has(status)) this.#line(`${id}: ${status}`);
  }

  #summary(): void {
    const now = this.#now();
    if (now - this.#lastSummary < this.#everyMs) return;
    this.#lastSummary = now;
    let current = 0;
    let total = 0;
    for (const l of this.#layers.values()) {
      current += l.current;
      total += l.total;
    }
    const n = this.#layers.size;
    this.#line(`Downloading ${n} layer${n === 1 ? "" : "s"}: ${formatBytes(current)} of ${formatBytes(total)}`);
  }
}

/** Pull failures that need credentials get a hint: registry logins aren't stored yet. */
export function pullErrorMessage(message: string): string {
  const m = message.slice(0, 400);
  return /denied|unauthorized|authentication required|docker login|no basic auth/i.test(m)
    ? `${m}. Private registries need credentials, which Bulkhead doesn't store yet.`
    : m;
}
