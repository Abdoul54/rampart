/*
 * A secret found in an image is told apart by the rule that matched and the
 * file it's in. Never by its value: Rampart doesn't keep it, not even hashed.
 */

/** The image rule that reports secrets. */
export const SECRET_RULE_ID = "RP-I004";

export interface SecretRef {
  /** Trivy's rule, e.g. `github-pat`. */
  ruleId: string;
  /** The file in the image. */
  path: string;
}

const keyOf = (s: SecretRef) => `${s.ruleId}\n${s.path}`;

/** Rule id and path only, each pair once. */
export function secretRefs(secrets: readonly SecretRef[]): SecretRef[] {
  return [...new Map(secrets.map((s) => [keyOf(s), { ruleId: s.ruleId, path: s.path }])).values()];
}

/** The secrets an acceptance wasn't given for. */
export function uncoveredSecrets(found: readonly SecretRef[], accepted: readonly SecretRef[]): SecretRef[] {
  const known = new Set(accepted.map(keyOf));
  return found.filter((s) => !known.has(keyOf(s)));
}

/**
 * Whether an acceptance still covers what is found now. Accepting a secret
 * covers the ones found at that time: another one opens the finding again.
 * Acceptances from before 0.8.1 don't say which secrets they were given for:
 * they cover the evidence the finding was last seen with. Findings without
 * secrets are covered whatever their evidence.
 */
export function acceptanceCovers(
  acceptance: { acceptedSecrets: readonly SecretRef[] | null; detail: string },
  now: { secrets?: readonly SecretRef[] | null; detail: string },
): boolean {
  if (!now.secrets) return true;
  if (!acceptance.acceptedSecrets) return acceptance.detail === now.detail;
  return uncoveredSecrets(now.secrets, acceptance.acceptedSecrets).length === 0;
}
