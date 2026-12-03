import { readFileSync } from "node:fs";
import { type ParsedReport, parseTrivyReport } from "../modules/scanner/report.ts";

/**
 * Real `trivy image --format json` output (v0.76.2) for alpine:3.10.0 and for
 * an image with a planted GitHub token, trimmed. The temp tar path is
 * `__INPUT__` and the matched secret `__SECRET__`: tests put a fake token in
 * at runtime so no token-shaped string is ever committed.
 */
export const FIXTURE_INPUT = "/data/tmp/scan-AbC123/image.tar";
export const FAKE_TOKEN = ["ghp", "_", "Zz9".repeat(12)].join("");
export type FixtureName = "trivy-alpine-3.10.0" | "trivy-leaky";

export function fixture(name: FixtureName, input = FIXTURE_INPUT): string {
  return readFileSync(new URL(`../modules/scanner/fixtures/${name}.json`, import.meta.url), "utf8")
    .replaceAll("__INPUT__", input)
    .replaceAll("__SECRET__", FAKE_TOKEN);
}

export function parsedFixture(name: FixtureName): ParsedReport {
  return parseTrivyReport(fixture(name), FIXTURE_INPUT);
}
