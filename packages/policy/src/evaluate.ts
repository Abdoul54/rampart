import { RULES } from "./rules.ts";
import { SECRET_RULE_ID, type SecretRef, secretRefs } from "./secrets.ts";
import type { ComposeContext, ComposeProject, ComposeService, ContainerInspect, ContainerRuntime, ImageScanFacts, Rule, Severity, Subject } from "./types.ts";

export interface RuleResult {
  ruleId: string;
  severity: Severity;
  detail: string;
  /** RP-I004 only: which secrets, by rule id and path. */
  secrets?: SecretRef[];
}

/** `project/service` when compose labels are present, else the container name. Never the id. */
export function subjectOf(inspect: ContainerInspect): Subject {
  const labels = inspect.Config.Labels ?? {};
  const project = labels["com.docker.compose.project"];
  const service = labels["com.docker.compose.service"];
  if (project && service) return composeSubject(project, service);
  const name = inspect.Name.replace(/^\//, "");
  return { type: "container", ref: name, project: null, service: null };
}

export function composeSubject(project: string, service: string): Subject {
  return { type: "service", ref: `${project}/${service}`, project, service };
}

function run(rule: Rule, check: () => ReturnType<NonNullable<Rule["checkContainer"]>>): RuleResult | null {
  const v = check();
  return v ? { ruleId: rule.id, severity: v.severity ?? rule.severity, detail: v.detail } : null;
}

/** Container rules on inspect JSON, plus what was observed at runtime (`runtime`), if anything. */
export function evaluateContainer(inspect: ContainerInspect, rules: readonly Rule[] = RULES, runtime: ContainerRuntime = {}): RuleResult[] {
  return rules
    .flatMap((rule) => (rule.checkContainer ? [run(rule, () => rule.checkContainer?.(inspect, runtime) ?? null)] : []))
    .filter((r): r is RuleResult => r !== null);
}

/** Image rules (RP-I…) on the facts from the latest scan of an image. */
export function evaluateImage(facts: ImageScanFacts, rules: readonly Rule[] = RULES): RuleResult[] {
  return rules
    .flatMap((rule) => (rule.checkImage ? [run(rule, () => rule.checkImage?.(facts) ?? null)] : []))
    .filter((r): r is RuleResult => r !== null)
    .map((r) => (r.ruleId === SECRET_RULE_ID ? { ...r, secrets: secretRefs(facts.secrets) } : r));
}

export function evaluateComposeService(
  service: ComposeService,
  project: ComposeProject,
  ctx: ComposeContext = {},
  rules: readonly Rule[] = RULES,
): RuleResult[] {
  return rules
    .flatMap((rule) => (rule.checkCompose ? [run(rule, () => rule.checkCompose?.(service, project, ctx) ?? null)] : []))
    .filter((r): r is RuleResult => r !== null);
}

export interface ServiceResults {
  service: string;
  subject: Subject;
  labels: Record<string, string>;
  results: RuleResult[];
}

/**
 * Every compose rule on every service. `runtimeOnly` keeps the rules that also
 * judge deployed stacks from their stored file (`composeAtRuntime`).
 */
export function evaluateCompose(project: ComposeProject, ctx: ComposeContext = {}, opts: { runtimeOnly?: boolean } = {}): ServiceResults[] {
  const rules = opts.runtimeOnly ? RULES.filter((r) => r.composeAtRuntime) : RULES;
  return project.services.map((service) => ({
    service: service.name,
    subject: composeSubject(project.name, service.name),
    labels: service.labels,
    results: evaluateComposeService(service, project, ctx, rules),
  }));
}
