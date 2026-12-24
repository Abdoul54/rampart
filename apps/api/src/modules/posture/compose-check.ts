import {
  countSeverities,
  evaluateCompose,
  evaluateImage,
  exceptionFields,
  gate,
  type GateFinding,
  type GateUnscanned,
  type ImageFacts,
  type ImageScanFacts,
  normalizeCompose,
  type RuleResult,
  RULES_BY_ID,
  SEVERITIES,
} from "@rampart/policy";
import { type ComposeCheckResult, type ComposeFinding, imageRepositories } from "@rampart/shared";
import { parse } from "yaml";
import { errors } from "../../lib/errors.ts";
import type { DockerClient } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";
import type { ResolvedPolicy } from "../policies/service.ts";
import { envFileEntries } from "../stacks/env-scrub.ts";

/** Facts for the image rules from each image's latest scan (accepted CVEs left out); unscanned images get none. */
export type ImageFactsLookup = (images: { imageId: string; repositories: string[] }[]) => Map<string, ImageScanFacts>;

/**
 * Pre-deploy check and gate: the compose rules on a stack's file, plus the
 * image rules for images already on the host that have a scan of their
 * digest, then the stack's effective policy. Never pulls, never scans.
 * Images already on the host are inspected so the root and healthcheck rules
 * can use the image defaults. A finding with an active risk acceptance on
 * `project/service` doesn't block. Compose labels and image names prove
 * nothing before deploy, so there are no documented exceptions here.
 * .env values are only used to interpolate, in memory, and never returned.
 */
export async function checkCompose(input: {
  client: DockerClient | null;
  project: string;
  composeYaml: string;
  envText: string | null;
  policy: ResolvedPolicy;
  imageFacts?: ImageFactsLookup | null;
  /** Whether a risk acceptance on this subject (`project/service`) covers what was found now. */
  accepted?: (subject: string, found: RuleResult) => boolean;
}): Promise<ComposeCheckResult> {
  let raw: unknown;
  try {
    raw = parse(input.composeYaml, { merge: true });
  } catch {
    throw errors.badRequest("The compose file isn't valid YAML");
  }
  const entries = envFileEntries(input.envText ?? "");
  const project = normalizeCompose(raw, {
    project: input.project,
    env: Object.fromEntries(entries.map((e) => [e.name, e.value])),
    envFiles: input.envText ? { ".env": entries.map((e) => e.name) } : {},
  });

  const images: Record<string, ImageFacts | undefined> = {};
  const imageIds: Record<string, string> = {};
  const refs = [...new Set(project.services.map((s) => s.image).filter((i): i is string => !!i))];
  if (input.client) {
    const client = input.client;
    await Promise.all(
      refs.map(async (ref) => {
        try {
          const inspect = (await withTimeout(client.getImage(ref).inspect())) as { Id?: string; Config?: { User?: string; Healthcheck?: { Test?: string[] } } };
          const test = inspect.Config?.Healthcheck?.Test ?? [];
          images[ref] = { user: inspect.Config?.User ?? "", healthcheck: test.length > 0 && test[0] !== "NONE" };
          if (inspect.Id) imageIds[ref] = inspect.Id;
        } catch {
          // Not on the host (or Docker unreachable): judged after deploy, and unscanned for the gate.
        }
      }),
    );
  }

  // Image rules (RP-I…) from the scan of the digest each service would run.
  const ids = [...new Set(Object.values(imageIds))];
  const facts = ids.length && input.imageFacts ? input.imageFacts(ids.map((imageId) => ({ imageId, repositories: imageRepositories(refs.filter((r) => imageIds[r] === imageId)) }))) : new Map<string, ImageScanFacts>();

  const accepted = input.accepted ?? (() => false);
  const findings: ComposeFinding[] = [];
  const unscanned: GateUnscanned[] = [];
  for (const svc of evaluateCompose(project, { images })) {
    const spec = project.services.find((s) => s.name === svc.service);
    const results = [...svc.results];
    const imageId = spec?.image ? imageIds[spec.image] : undefined;
    const f = imageId ? facts.get(imageId) : undefined;
    if (f) results.push(...evaluateImage(f));
    else unscanned.push({ subject: svc.subject.ref, service: svc.service, image: spec?.image ?? `${svc.service} (built from source)` });
    for (const r of results) {
      findings.push({
        ruleId: r.ruleId,
        title: RULES_BY_ID.get(r.ruleId)?.title ?? r.ruleId,
        severity: r.severity,
        service: svc.service,
        detail: r.detail,
        ...exceptionFields(null),
        accepted: accepted(svc.subject.ref, r),
        ...(r.secrets ? { secrets: r.secrets } : {}),
      });
    }
  }
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.service.localeCompare(b.service) || a.ruleId.localeCompare(b.ruleId));

  const gateFindings: GateFinding[] = findings.map((f) => ({
    ruleId: f.ruleId,
    severity: f.severity,
    subject: `${project.name}/${f.service}`,
    service: f.service,
    detail: f.detail,
    accepted: f.accepted,
  }));
  const imagesUnknown = project.services
    .filter((s) => s.image && !images[s.image] && (s.user === null || s.healthcheck === "absent"))
    .map((s) => s.name);
  return {
    findings,
    counts: countSeverities(findings.map((f) => f.severity)),
    imagesUnknown,
    gate: gate(input.policy.spec, { findings: gateFindings, unscanned }),
    policy: input.policy.ref,
  };
}
