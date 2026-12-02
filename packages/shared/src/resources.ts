import { z } from "zod";
import type { RedactableValue } from "./containers.ts";
import type { JobInfo } from "./jobs.ts";

/*
 * Images, volumes and networks, live from Docker (nothing is stored).
 * Ids and names go into Docker API paths, so they are validated strictly:
 * no "/" or anything else that could change the request path.
 */

export const imageIdSchema = z.string().regex(/^(?:sha256:)?[a-f0-9]{12,64}$/, "Invalid image id");
export const volumeNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/, "Invalid volume name");
export const networkRefSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, "Invalid network id or name");

// Docker image reference: [domain[:port]/]path[:tag][@sha256:digest]
const DOMAIN_PART = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
// A registry host needs a dot, a port or to be localhost (Docker's own rule); otherwise it's a path component.
const DOMAIN = `(?:(?:localhost|${DOMAIN_PART}(?:\\.${DOMAIN_PART})+)(?::[0-9]{1,5})?|${DOMAIN_PART}:[0-9]{1,5})`;
const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_REF = new RegExp(
  `^((?:${DOMAIN}/)?${COMPONENT}(?:/${COMPONENT})*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$`,
);

export interface ParsedImageRef {
  repository: string;
  /** Tag or digest to pull. Defaults to "latest": an empty tag would pull every tag. */
  tag: string;
  /** What to show and audit: repo:tag or repo@digest. */
  display: string;
  /** No tag was given, so "latest" was assumed. */
  implicitLatest: boolean;
}

export function parseImageRef(input: string): ParsedImageRef | null {
  const ref = input.trim();
  if (ref.length === 0 || ref.length > 255) return null;
  const m = IMAGE_REF.exec(ref);
  if (!m?.[1]) return null;
  const [, repository, tag, digest] = m;
  if (digest) return { repository, tag: digest, display: `${repository}@${digest}`, implicitLatest: false };
  return { repository, tag: tag ?? "latest", display: `${repository}:${tag ?? "latest"}`, implicitLatest: !tag };
}

export const imageRefSchema = z
  .string()
  .trim()
  .refine((s) => parseImageRef(s) !== null, "Not a valid image reference, e.g. nginx:1.27 or ghcr.io/org/app:2.1");

export const pullImageSchema = z.object({ ref: imageRefSchema });

/** Typed confirmations: the resource's name, or the environment's name for prunes. */
export const removeImageSchema = z.object({ confirmName: z.string().min(1), force: z.boolean().optional() });
export const removeResourceSchema = z.object({ confirmName: z.string().min(1) });

export const IMAGE_PRUNE_MODES = ["dangling", "unused"] as const;
export type ImagePruneMode = (typeof IMAGE_PRUNE_MODES)[number];
export const imagePruneQuerySchema = z.object({ mode: z.enum(IMAGE_PRUNE_MODES).default("dangling") });
export const pruneImagesSchema = z.object({ mode: z.enum(IMAGE_PRUNE_MODES).default("dangling"), confirmName: z.string().min(1) });

const boolString = z.enum(["true", "false"]).transform((v) => v === "true");
export const volumePruneQuerySchema = z.object({ includeNamed: boolString.default(false) });
export const pruneVolumesSchema = z.object({ includeNamed: z.boolean().default(false), confirmName: z.string().min(1) });
export const pruneNetworksSchema = z.object({ confirmName: z.string().min(1) });

/** A container using a resource. */
export interface ResourceUser {
  id: string;
  name: string;
  state: string;
}

export interface ImageSummary {
  id: string;
  shortId: string;
  /** repo:tag names; empty for a dangling image. */
  tags: string[];
  /** repo@sha256 digests (registry content digests): what scans key on. */
  digests: string[];
  size: number;
  created: string | null;
  containers: number;
  runningContainers: number;
  dangling: boolean;
  /** Bulkhead's own container uses it: it can't be removed from here. */
  isSelf: boolean;
}

export interface ImageLayer {
  created: string | null;
  createdBy: RedactableValue;
  size: number;
  comment: string;
}

export interface ImageDetail extends ImageSummary {
  os: string;
  architecture: string;
  /** Default user; "" means root. */
  user: string;
  workingDir: string;
  exposedPorts: string[];
  entrypoint: RedactableValue[];
  command: RedactableValue[];
  env: (RedactableValue & { name: string })[];
  labels: (RedactableValue & { key: string })[];
  history: ImageLayer[];
  usedBy: ResourceUser[];
}

export interface VolumeSummary {
  name: string;
  driver: string;
  scope: string;
  created: string | null;
  /** Created for a container without a name (Docker's prune only takes these by default). */
  anonymous: boolean;
  /** Compose project that created it. */
  project: string | null;
  containers: number;
  isSelf: boolean;
}

export interface VolumeDetail extends VolumeSummary {
  /** Host path; only for admins. */
  mountpoint: string | null;
  options: (RedactableValue & { key: string })[];
  labels: (RedactableValue & { key: string })[];
  usedBy: (ResourceUser & { destination: string; readOnly: boolean })[];
}

export interface VolumeSizes {
  /** Bytes per volume name; null when Docker didn't report it. */
  sizes: Record<string, number | null>;
  computedAt: string;
}

export interface NetworkSummary {
  id: string;
  shortId: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  attachable: boolean;
  ipv6: boolean;
  subnets: string[];
  gateways: string[];
  /** bridge, host, none (and swarm's): never removable. */
  builtIn: boolean;
  project: string | null;
  containers: number;
  created: string | null;
  isSelf: boolean;
}

export interface NetworkDetail extends NetworkSummary {
  options: (RedactableValue & { key: string })[];
  labels: (RedactableValue & { key: string })[];
  usedBy: (ResourceUser & { ipv4: string | null; ipv6: string | null })[];
}

/** What a prune would delete, as computed just now (Docker has no dry run). */
export interface PrunePreview {
  items: { id: string; name: string; size: number | null }[];
  totalBytes: number | null;
}

export interface PruneResult {
  deleted: string[];
  spaceReclaimed: number | null;
  /** Items that were in the preview but couldn't be removed (e.g. now in use). */
  skipped: { name: string; reason: string }[];
}

export type ImagePullJob = JobInfo<"pull"> & { ref: string };

/** The name typed to confirm removing an image: its first tag, else its short id. */
export function imageDisplayName(image: Pick<ImageSummary, "tags" | "shortId">): string {
  return image.tags[0] ?? image.shortId;
}
