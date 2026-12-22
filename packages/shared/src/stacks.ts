import { z } from "zod";
import { deployOverrideSchema, type StackPolicyState } from "./policies.ts";
import type { JobInfo, JobMessage, JobStatus } from "./jobs.ts";

/**
 * A stack is a compose project Rampart manages: its name is the compose
 * project name (`-p`), so it follows compose's rules, kept lowercase.
 */
export const STACK_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const STACK_NAME_HINT = "Lowercase letters, digits, - and _, starting with a letter or digit (max 63)";

/** Size caps for what's stored and run. */
export const COMPOSE_MAX_BYTES = 256 * 1024;
export const STACK_ENV_MAX_BYTES = 64 * 1024;

export const stackNameSchema = z.string().trim().regex(STACK_NAME_PATTERN, STACK_NAME_HINT);
export const composeYamlSchema = z
  .string()
  .min(1, "The compose file is empty")
  .refine((s) => Buffer.byteLength(s) <= COMPOSE_MAX_BYTES, "The compose file is larger than 256 KB");
export const stackEnvSchema = z
  .string()
  .refine((s) => Buffer.byteLength(s) <= STACK_ENV_MAX_BYTES, "The .env file is larger than 64 KB");

export const createStackSchema = z.object({
  name: stackNameSchema,
  composeYaml: composeYamlSchema,
  env: stackEnvSchema.optional(),
});

/** `env`: omitted keeps the stored .env, null removes it, a string replaces it (it's write-only). */
export const updateStackSchema = z.object({
  composeYaml: composeYamlSchema,
  env: stackEnvSchema.nullable().optional(),
});

/**
 * Validate without saving. For an existing stack pass `stackId` (its name and,
 * when `env` is omitted, its stored .env are used); for a new one, `name`.
 */
export const validateStackSchema = z.object({
  composeYaml: composeYamlSchema,
  env: stackEnvSchema.optional(),
  stackId: z.string().min(1).optional(),
  name: stackNameSchema.optional(),
});

export const deleteStackSchema = z.object({ confirmName: z.string().min(1) });
export const stackActionSchema = z.object({ force: z.boolean().optional() });
/**
 * Deploy and redeploy: `acknowledgedFindings` is how many pre-deploy findings
 * the user saw. Warn-only: any number proceeds, but it must match the server's
 * own check (409 otherwise) and it's recorded in the audit log.
 */
export const deployStackSchema = stackActionSchema.extend({
  acknowledgedFindings: z.number().int().min(0).optional(),
  /** Break-glass past a blocking policy (admins with policies:override). */
  override: deployOverrideSchema.optional(),
});
/** Pre-deploy check of an unsaved file (same inputs as validate). */
export const checkStackSchema = validateStackSchema;
export const downStackSchema = z.object({
  confirmName: z.string().min(1),
  removeVolumes: z.boolean().default(false),
  force: z.boolean().optional(),
});

export type CreateStackInput = z.infer<typeof createStackSchema>;
export type UpdateStackInput = z.infer<typeof updateStackSchema>;

export const STACK_JOB_KINDS = ["deploy", "redeploy", "pull", "stop", "start", "down"] as const;
export type StackJobKind = (typeof STACK_JOB_KINDS)[number];
export type StackJobStatus = JobStatus;

export type StackJob = JobInfo<StackJobKind>;

/** A finished job whose output was kept (the last few per stack, size-capped). */
export interface StackJobRecord extends StackJob {
  /** Lines kept. */
  lineCount: number;
  /** Earlier lines that weren't kept (long outputs keep their end, where errors are). */
  droppedLines: number;
}

export interface StackJobLog {
  job: StackJobRecord;
  lines: string[];
}

/** running: every container up; partial: some; stopped: none up; down: no containers; unknown: Docker unreachable. */
export type StackStatus = "running" | "partial" | "stopped" | "down" | "unknown";

export interface StackContainer {
  id: string;
  name: string;
  state: string;
  status: string;
  health: string | null;
}

export interface StackServiceView {
  name: string;
  /** From the compose file (managed stacks), else from the containers. */
  image: string | null;
  containers: StackContainer[];
}

export interface StackCounts {
  running: number;
  total: number;
}

export interface StackSummary {
  id: string;
  name: string;
  status: StackStatus;
  /** Services in the compose file. */
  services: number;
  containers: StackCounts;
  deployedAt: string | null;
  updatedAt: string;
  /** The saved file (or .env) differs from what was last deployed. */
  changedSinceDeploy: boolean;
  /** One of its containers is Rampart itself: stop/down/redeploy need force. */
  containsSelf: boolean;
  lastJob: StackJob | null;
  /** The effective policy's name. */
  policy: string;
  /** Running past a policy: a break-glass deploy, or a weaker stack policy with a reason. */
  overridden: boolean;
}

/** A compose project on the host that Rampart didn't create. Read-only. */
export interface UnmanagedStack {
  name: string;
  status: StackStatus;
  containers: StackCounts;
  containsSelf: boolean;
}

export interface StackDetail extends StackSummary {
  /** null when the caller can't read it (viewers): compose files often hold secrets. */
  composeYaml: string | null;
  /** Variable names in the stored .env. Values are never returned. */
  envNames: string[];
  serviceList: StackServiceView[];
  policyState: StackPolicyState;
  /** The latest finished deploy or redeploy with a kept log; null for viewers. */
  lastDeploy: StackJobRecord | null;
}

export interface ComposeAvailability {
  available: boolean;
  version: string | null;
}

export interface StackIssue {
  message: string;
  /** 1-based line in the compose file, when known. */
  line?: number;
}

export type StackValidation =
  | { ok: true; services: string[]; /** Compose will run it, but it's likely not what was meant. */ warnings: StackIssue[] }
  | { ok: false; issues: StackIssue[] };

/** Server -> client messages on a job output socket. */
export type StackJobMessage = JobMessage<StackJob>;

/** Variable names in a .env text (KEY=value lines; comments and blanks skipped). */
export function envFileNames(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const name = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line)?.[1];
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}
