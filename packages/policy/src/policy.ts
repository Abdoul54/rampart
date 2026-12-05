import { parseDocument, stringify } from "yaml";
import { RULES, RULES_BY_ID } from "./rules.ts";
import { SEVERITIES, type Severity } from "./types.ts";

/**
 * Policies: which findings stop a deploy. Pure, like the rest of this package:
 * the API stores and assigns policies, and the CLI gate (Phase 2) reads the
 * same YAML file and calls the same `gate()`.
 *
 * A finding's action comes from its rule's entry in `rules` if there is one,
 * else from `block.severities`: block if its severity is listed, warn if not.
 * `off` drops the rule. In `warn` mode nothing blocks: what would block is
 * reported as a warning, flagged `wouldBlock`.
 */

export const POLICY_API_VERSION = "rampart/v1";
export const POLICY_KIND = "Policy";
export const POLICY_MODES = ["warn", "block"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];
export const RULE_ACTIONS = ["block", "warn", "off"] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number];
export const UNSCANNED_ACTIONS = ["allow", "warn", "block"] as const;
export type UnscannedAction = (typeof UNSCANNED_ACTIONS)[number];

/** Lowercase, digits and dashes: it appears in YAML, URLs and the CLI's `--policy`. */
export const POLICY_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const POLICY_DESCRIPTION_MAX = 500;

export interface PolicySpec {
  name: string;
  description: string | null;
  mode: PolicyMode;
  block: { severities: Severity[] };
  /** Per-rule overrides, by rule id. */
  rules: Record<string, RuleAction>;
  images: {
    /** Images with no scan of their digest at deploy time (not on the host, or never scanned). */
    unscanned: UnscannedAction;
  };
}

export const BASELINE: Readonly<PolicySpec> = Object.freeze<PolicySpec>({
  name: "baseline",
  description: "Report every finding; block nothing. Deploys with findings need them acknowledged.",
  mode: "warn",
  block: { severities: [] },
  rules: {},
  images: { unscanned: "allow" },
});

export const STRICT: Readonly<PolicySpec> = Object.freeze<PolicySpec>({
  name: "strict",
  description: "Block deploys with a critical or high finding that isn't accepted. Unscanned images warn.",
  mode: "block",
  block: { severities: ["critical", "high"] },
  rules: {},
  images: { unscanned: "warn" },
});

/** Shipped with Rampart, read-only: they change only with a release. The id is the name. */
export const BUILTIN_POLICIES: readonly Readonly<PolicySpec>[] = [BASELINE, STRICT];
export const BUILTIN_POLICY_IDS = BUILTIN_POLICIES.map((p) => p.name);
export const DEFAULT_POLICY_ID = "baseline";

export function builtinPolicy(id: string): Readonly<PolicySpec> | null {
  return BUILTIN_POLICIES.find((p) => p.name === id) ?? null;
}

// ------------------------------------------------------------------ actions

/** What a policy does with a finding of this rule and severity, mode left aside. */
export function ruleAction(policy: PolicySpec, ruleId: string, severity: Severity): RuleAction {
  return policy.rules[ruleId] ?? (policy.block.severities.includes(severity) ? "block" : "warn");
}

/** The action that applies: in warn mode a block is a warning. */
export function effectiveAction(policy: PolicySpec, ruleId: string, severity: Severity): RuleAction {
  const action = ruleAction(policy, ruleId, severity);
  return action === "block" && policy.mode !== "block" ? "warn" : action;
}

export function unscannedAction(policy: PolicySpec): UnscannedAction {
  const action = policy.images.unscanned;
  return action === "block" && policy.mode !== "block" ? "warn" : action;
}

/** `blocks` if a running container with this finding violates the policy (block mode, block action). */
export function blocks(policy: PolicySpec, ruleId: string, severity: Severity): boolean {
  return effectiveAction(policy, ruleId, severity) === "block";
}

// ------------------------------------------------------------------ strictness

const RANK: Record<RuleAction, number> = { off: 0, warn: 1, block: 2 };
const UNSCANNED_RANK: Record<UnscannedAction, number> = { allow: 0, warn: 1, block: 2 };

/** Severities a rule can report: its own and, for graded rules, any below it. */
function severitiesOf(ruleId: string): Severity[] {
  const rule = RULES_BY_ID.get(ruleId);
  if (!rule) return [...SEVERITIES];
  return SEVERITIES.slice(SEVERITIES.indexOf(rule.severity));
}

export interface Weakening {
  /** A rule id, or "images.unscanned". */
  what: string;
  severity: Severity | null;
  from: RuleAction | UnscannedAction;
  to: RuleAction | UnscannedAction;
}

/**
 * Where `candidate` does less than `reference`: a finding `reference` blocks
 * that `candidate` only warns about or ignores, a warning it drops, or
 * unscanned images it lets through. Empty: `candidate` is at least as strict.
 * Compares effective actions (mode included) for every rule and every severity
 * the rule can report.
 */
export function weakerThan(candidate: PolicySpec, reference: PolicySpec): Weakening[] {
  const out: Weakening[] = [];
  for (const rule of RULES) {
    for (const severity of severitiesOf(rule.id)) {
      const from = effectiveAction(reference, rule.id, severity);
      const to = effectiveAction(candidate, rule.id, severity);
      if (RANK[to] < RANK[from]) out.push({ what: rule.id, severity, from, to });
    }
  }
  const from = unscannedAction(reference);
  const to = unscannedAction(candidate);
  if (UNSCANNED_RANK[to] < UNSCANNED_RANK[from]) out.push({ what: "images.unscanned", severity: null, from, to });
  return out;
}

/** One line per weakening, grouped by rule: "RP-C001 critical: block → warn". */
export function describeWeakenings(list: readonly Weakening[]): string[] {
  return list.map((w) => `${w.what}${w.severity ? ` ${w.severity}` : ""}: ${w.from} → ${w.to}`);
}

// ------------------------------------------------------------------ YAML

export type PolicyParseResult = { ok: true; policy: PolicySpec } | { ok: false; errors: string[] };

const TOP_KEYS = new Set(["apiVersion", "kind", "name", "description", "mode", "block", "rules", "images"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (values: readonly string[]) => values.join(", ");

/**
 * Validate a policy object (parsed YAML or a JSON body). Strict on purpose:
 * unknown keys and unknown rule ids are errors, so a file written for a newer
 * Rampart is refused instead of being applied in part.
 */
export function validatePolicy(input: unknown): PolicyParseResult {
  const errors: string[] = [];
  if (!isObject(input)) return { ok: false, errors: ["A policy is a YAML mapping (apiVersion, kind, name, mode…)"] };
  for (const key of Object.keys(input)) if (!TOP_KEYS.has(key)) errors.push(`Unknown key "${key}"`);
  if (input.apiVersion !== POLICY_API_VERSION) errors.push(`apiVersion must be "${POLICY_API_VERSION}"`);
  if (input.kind !== POLICY_KIND) errors.push(`kind must be "${POLICY_KIND}"`);

  const name = input.name;
  if (typeof name !== "string" || !POLICY_NAME.test(name)) errors.push("name: lowercase letters, digits and dashes, 1 to 64 characters");

  let description: string | null = null;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== "string") errors.push("description must be text");
    else if (input.description.length > POLICY_DESCRIPTION_MAX) errors.push(`description: at most ${POLICY_DESCRIPTION_MAX} characters`);
    else description = input.description.trim() || null;
  }

  const mode = input.mode;
  if (!(POLICY_MODES as readonly unknown[]).includes(mode)) errors.push(`mode must be one of: ${list(POLICY_MODES)}`);

  const severities: Severity[] = [];
  if (input.block !== undefined) {
    if (!isObject(input.block)) errors.push("block must be a mapping (severities)");
    else {
      for (const key of Object.keys(input.block)) if (key !== "severities") errors.push(`Unknown key "block.${key}"`);
      const s = input.block.severities;
      if (s !== undefined && !Array.isArray(s)) errors.push("block.severities must be a list");
      for (const v of Array.isArray(s) ? s : []) {
        if (!(SEVERITIES as readonly unknown[]).includes(v)) errors.push(`block.severities: "${String(v)}" isn't one of ${list(SEVERITIES)}`);
        else if (!severities.includes(v as Severity)) severities.push(v as Severity);
      }
    }
  }
  severities.sort((a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b));

  const rules: Record<string, RuleAction> = {};
  if (input.rules !== undefined && input.rules !== null) {
    if (!isObject(input.rules)) errors.push("rules must be a mapping of rule id to block, warn or off");
    else {
      for (const [id, action] of Object.entries(input.rules)) {
        if (!RULES_BY_ID.has(id)) errors.push(`rules: unknown rule "${id}" (this Rampart knows ${RULES[0]?.id}…${RULES.at(-1)?.id})`);
        else if (!(RULE_ACTIONS as readonly unknown[]).includes(action)) errors.push(`rules.${id} must be one of: ${list(RULE_ACTIONS)}`);
        else rules[id] = action as RuleAction;
      }
    }
  }

  let unscanned: UnscannedAction = "allow";
  if (input.images !== undefined && input.images !== null) {
    if (!isObject(input.images)) errors.push("images must be a mapping (unscanned)");
    else {
      for (const key of Object.keys(input.images)) if (key !== "unscanned") errors.push(`Unknown key "images.${key}"`);
      const u = input.images.unscanned;
      if (u !== undefined) {
        if (!(UNSCANNED_ACTIONS as readonly unknown[]).includes(u)) errors.push(`images.unscanned must be one of: ${list(UNSCANNED_ACTIONS)}`);
        else unscanned = u as UnscannedAction;
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    policy: { name: name as string, description, mode: mode as PolicyMode, block: { severities }, rules: sortRules(rules), images: { unscanned } },
  };
}

function sortRules(rules: Record<string, RuleAction>): Record<string, RuleAction> {
  return Object.fromEntries(Object.entries(rules).sort(([a], [b]) => a.localeCompare(b)));
}

export const POLICY_YAML_MAX_BYTES = 64 * 1024;

/** Parse a policy file. Aliases and custom tags are refused (no billion laughs, no surprises). */
export function parsePolicyYaml(text: string): PolicyParseResult {
  if (new TextEncoder().encode(text).length > POLICY_YAML_MAX_BYTES) return { ok: false, errors: [`A policy file is at most ${POLICY_YAML_MAX_BYTES / 1024} KiB`] };
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length) return { ok: false, errors: doc.errors.slice(0, 5).map((e) => `YAML: ${e.message.split("\n")[0]}`) };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return { ok: false, errors: [`YAML: ${(error as Error).message.split("\n")[0]}`] };
  }
  return validatePolicy(value);
}

/** The file Rampart exports, and the one the CLI gate reads. */
export function policyToYaml(policy: PolicySpec): string {
  const body = {
    apiVersion: POLICY_API_VERSION,
    kind: POLICY_KIND,
    name: policy.name,
    ...(policy.description ? { description: policy.description } : {}),
    mode: policy.mode,
    block: { severities: policy.block.severities },
    rules: sortRules(policy.rules),
    images: { unscanned: policy.images.unscanned },
  };
  return [
    "# Rampart policy. Import it in Settings → Policies; the CLI gate reads the same file.",
    "# mode: warn (report only) | block (stop deploys with a blocking finding)",
    "# rules: per-rule override, by rule id: block | warn | off",
    "# images.unscanned: images with no scan of their digest at deploy time: allow | warn | block",
    stringify(body, { lineWidth: 0 }).trimEnd(),
    "",
  ].join("\n");
}

/** Stable fingerprint of what a policy does (not its name or description): a change invalidates reasons given for it. */
export function policyFingerprint(policy: PolicySpec): string {
  return JSON.stringify({ m: policy.mode, b: policy.block.severities, r: sortRules(policy.rules), u: policy.images.unscanned });
}
