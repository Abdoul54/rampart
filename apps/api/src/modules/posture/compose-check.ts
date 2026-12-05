import {
  countSeverities,
  evaluateCompose,
  exceptionFields,
  type ImageFacts,
  normalizeCompose,
  RULES_BY_ID,
  SEVERITIES,
} from "@rampart/policy";
import type { ComposeCheckResult, ComposeFinding } from "@rampart/shared";
import { parse } from "yaml";
import { errors } from "../../lib/errors.ts";
import type { DockerClient } from "../environments/docker.ts";
import { withTimeout } from "../environments/docker.ts";
import { envFileEntries } from "../stacks/env-scrub.ts";

/**
 * Pre-deploy check: the compose rules on a stack's file. Images already on
 * the host are inspected (never pulled) so the root and healthcheck rules can
 * use the image defaults; for the others those two are judged after deploy.
 * .env values are only used to interpolate, in memory, and never returned.
 */
export async function checkCompose(input: {
  client: DockerClient | null;
  project: string;
  composeYaml: string;
  envText: string | null;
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
  const refs = [...new Set(project.services.map((s) => s.image).filter((i): i is string => !!i))];
  if (input.client) {
    const client = input.client;
    await Promise.all(
      refs.map(async (ref) => {
        try {
          const inspect = (await withTimeout(client.getImage(ref).inspect())) as { Config?: { User?: string; Healthcheck?: { Test?: string[] } } };
          const test = inspect.Config?.Healthcheck?.Test ?? [];
          images[ref] = { user: inspect.Config?.User ?? "", healthcheck: test.length > 0 && test[0] !== "NONE" };
        } catch {
          // Not on the host (or Docker unreachable): judged after deploy.
        }
      }),
    );
  }

  const findings: ComposeFinding[] = evaluateCompose(project, { images }).flatMap((svc) =>
    svc.results.map((r) => ({
      ruleId: r.ruleId,
      title: RULES_BY_ID.get(r.ruleId)?.title ?? r.ruleId,
      severity: r.severity,
      service: svc.service,
      detail: r.detail,
      // No documented exception before deploy: a compose file's labels and image names prove nothing (only a running, verified proxy does).
      ...exceptionFields(null),
    })),
  );
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.service.localeCompare(b.service) || a.ruleId.localeCompare(b.ruleId));

  const imagesUnknown = project.services
    .filter((s) => s.image && !images[s.image] && (s.user === null || s.healthcheck === "absent"))
    .map((s) => s.name);
  return { findings, counts: countSeverities(findings.map((f) => f.severity)), imagesUnknown };
}
