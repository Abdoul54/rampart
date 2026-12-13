import { describe, expect, it } from "vitest";
import { documentedException, officialAgentDigest, repositoryName, officialProxyDigest, selfComponent, verifyAgent, verifySocketProxy } from "./exceptions.ts";
import { blockingKeys, gate, type GateFinding } from "./gate.ts";
import {
  BASELINE,
  BUILTIN_POLICIES,
  blocks,
  effectiveAction,
  parsePolicyYaml,
  type PolicySpec,
  policyFingerprint,
  policyToYaml,
  STRICT,
  validatePolicy,
  weakerThan,
} from "./policy.ts";
import { RULES } from "./rules.ts";

const finding = (ruleId: string, severity: GateFinding["severity"], extra: Partial<GateFinding> = {}): GateFinding => ({
  ruleId,
  severity,
  subject: "shop/web",
  service: "web",
  detail: "evidence",
  accepted: false,
  ...extra,
});

const custom = (over: Partial<PolicySpec> = {}): PolicySpec => ({
  name: "custom",
  description: null,
  mode: "block",
  block: { severities: ["critical"] },
  rules: {},
  images: { unscanned: "allow" },
  ...over,
});

describe("built-in policies", () => {
  it("baseline warns on everything and blocks nothing", () => {
    for (const rule of RULES) expect(effectiveAction(BASELINE, rule.id, rule.severity), rule.id).toBe("warn");
    expect(BASELINE.images.unscanned).toBe("allow");
  });

  it("strict blocks critical and high, warns on the rest, warns on unscanned images", () => {
    for (const rule of RULES) {
      const expected = rule.severity === "critical" || rule.severity === "high" ? "block" : "warn";
      expect(effectiveAction(STRICT, rule.id, rule.severity), rule.id).toBe(expected);
    }
    expect(STRICT.images.unscanned).toBe("warn");
  });

  it("are frozen and valid, and round-trip through YAML", () => {
    for (const p of BUILTIN_POLICIES) {
      expect(Object.isFrozen(p)).toBe(true);
      const parsed = parsePolicyYaml(policyToYaml(p));
      expect(parsed).toEqual({ ok: true, policy: { ...p, block: { severities: [...p.block.severities] }, rules: { ...p.rules }, images: { ...p.images } } });
    }
  });
});

describe("rule actions", () => {
  it("a per-rule override wins over the severity list, both ways", () => {
    const p = custom({ rules: { "RP-C013": "block", "RP-C001": "warn", "RP-C011": "off" } });
    expect(effectiveAction(p, "RP-C013", "medium")).toBe("block");
    expect(effectiveAction(p, "RP-C001", "critical")).toBe("warn");
    expect(effectiveAction(p, "RP-C011", "low")).toBe("off");
    expect(effectiveAction(p, "RP-C002", "critical")).toBe("block");
    expect(effectiveAction(p, "RP-C003", "high")).toBe("warn");
  });

  it("warn mode never blocks", () => {
    const p = custom({ mode: "warn", rules: { "RP-C013": "block" } });
    expect(blocks(p, "RP-C002", "critical")).toBe(false);
    expect(effectiveAction(p, "RP-C013", "medium")).toBe("warn");
  });

  it("graded rules use the severity of the violation (RP-C014)", () => {
    expect(blocks(STRICT, "RP-C014", "high")).toBe(true);
    expect(blocks(STRICT, "RP-C014", "medium")).toBe(false);
  });
});

describe("gate", () => {
  it("blocks on a blocking finding, lists it first with its fix", () => {
    const r = gate(STRICT, { findings: [finding("RP-C011", "low"), finding("RP-C001", "critical")] });
    expect(r.blocked).toBe(true);
    expect(r.items.map((i) => [i.ruleId, i.status])).toEqual([
      ["RP-C001", "blocking"],
      ["RP-C011", "warning"],
    ]);
    expect(r.items[0]?.remediation?.text).toBeTruthy();
    expect(r.items[0]?.title).toBe("Privileged container");
    expect(r.counts).toEqual({ blocking: 1, warning: 1, accepted: 0, exempt: 0 });
    expect(blockingKeys(r)).toEqual(["finding:shop/web:RP-C001"]);
  });

  it("an accepted finding doesn't block", () => {
    const r = gate(STRICT, { findings: [finding("RP-C001", "critical", { accepted: true })] });
    expect(r.blocked).toBe(false);
    expect(r.items[0]?.status).toBe("accepted");
    expect(r.items[0]?.wouldBlock).toBe(true);
  });

  it("an exempt finding doesn't block and says why", () => {
    const r = gate(STRICT, { findings: [finding("RP-C002", "critical", { exemptReason: "proxy" })] });
    expect(r.blocked).toBe(false);
    expect(r.items[0]).toMatchObject({ status: "exempt", exemptReason: "proxy" });
  });

  it("off rules are left out", () => {
    const r = gate(custom({ rules: { "RP-C001": "off" } }), { findings: [finding("RP-C001", "critical")] });
    expect(r.items).toEqual([]);
    expect(r.blocked).toBe(false);
  });

  it("warn mode reports what block mode would stop", () => {
    const r = gate(custom({ mode: "warn" }), { findings: [finding("RP-C001", "critical")] });
    expect(r.blocked).toBe(false);
    expect(r.items[0]).toMatchObject({ status: "warning", wouldBlock: true });
    const dry = gate({ ...custom({ mode: "warn" }), mode: "block" }, { findings: [finding("RP-C001", "critical")] });
    expect(dry.blocked).toBe(true);
  });

  it("unscanned images: allow, warn or block", () => {
    const unscanned = [{ subject: "shop/web", service: "web", image: "nginx:1.29" }];
    expect(gate(custom({ images: { unscanned: "allow" } }), { findings: [], unscanned }).items).toEqual([]);
    expect(gate(STRICT, { findings: [], unscanned }).items[0]).toMatchObject({ kind: "unscanned", status: "warning", image: "nginx:1.29" });
    const blocked = gate(custom({ images: { unscanned: "block" } }), { findings: [], unscanned });
    expect(blocked.blocked).toBe(true);
    expect(blocked.items[0]?.remediation?.text).toMatch(/scan/);
    expect(gate(custom({ mode: "warn", images: { unscanned: "block" } }), { findings: [], unscanned }).items[0]?.status).toBe("warning");
  });
});

describe("strictness (a stack policy must not silently weaken its environment's)", () => {
  it("a policy is never weaker than itself; strict is not weaker than baseline", () => {
    for (const p of BUILTIN_POLICIES) expect(weakerThan(p, p)).toEqual([]);
    expect(weakerThan(STRICT, BASELINE)).toEqual([]);
  });

  it("baseline is weaker than strict: every critical and high rule, and unscanned images", () => {
    const w = weakerThan(BASELINE, STRICT);
    const blockingRules = RULES.filter((r) => r.severity === "critical" || r.severity === "high").map((r) => r.id);
    expect(new Set(w.map((x) => x.what))).toEqual(new Set([...blockingRules, "images.unscanned"]));
    expect(w.filter((x) => x.what !== "images.unscanned").every((x) => x.from === "block" && x.to === "warn")).toBe(true);
  });

  it("turning a warning off, or letting unscanned images through, is weaker", () => {
    expect(weakerThan(custom({ mode: "warn", rules: { "RP-C011": "off" } }), BASELINE)).toEqual([{ what: "RP-C011", severity: "low", from: "warn", to: "off" }]);
    expect(weakerThan(custom({ images: { unscanned: "allow" } }), custom({ images: { unscanned: "warn" } }))).toEqual([
      { what: "images.unscanned", severity: null, from: "warn", to: "allow" },
    ]);
  });

  it("a custom policy that blocks the same things per rule is not weaker", () => {
    const perRule = Object.fromEntries(RULES.filter((r) => r.severity === "critical" || r.severity === "high").map((r) => [r.id, "block" as const]));
    expect(weakerThan(custom({ block: { severities: [] }, rules: perRule, images: { unscanned: "warn" } }), STRICT)).toEqual([]);
  });

  it("block mode with the same rules but in warn mode is weaker", () => {
    expect(weakerThan({ ...STRICT, mode: "warn" }, STRICT).length).toBeGreaterThan(0);
  });

  it("the fingerprint ignores name and description, not behaviour", () => {
    expect(policyFingerprint({ ...STRICT, name: "x", description: "y" })).toBe(policyFingerprint(STRICT));
    expect(policyFingerprint({ ...STRICT, rules: { "RP-C011": "off" } })).not.toBe(policyFingerprint(STRICT));
  });
});

describe("policy YAML", () => {
  const yaml = `apiVersion: rampart/v1
kind: Policy
name: strict-plus
description: Strict, and unpinned tags block too.
mode: block
block:
  severities: [high, critical, high]
rules:
  RP-C013: block
  RP-C011: off
images:
  unscanned: warn
`;

  it("parses a valid file, normalizing severities and rule order", () => {
    expect(parsePolicyYaml(yaml)).toEqual({
      ok: true,
      policy: {
        name: "strict-plus",
        description: "Strict, and unpinned tags block too.",
        mode: "block",
        block: { severities: ["critical", "high"] },
        rules: { "RP-C011": "off", "RP-C013": "block" },
        images: { unscanned: "warn" },
      },
    });
  });

  it("export then import gives the same policy", () => {
    const first = parsePolicyYaml(yaml);
    if (!first.ok) throw new Error("invalid");
    expect(parsePolicyYaml(policyToYaml(first.policy))).toEqual(first);
  });

  it("refuses unknown keys, unknown rules, bad values and the wrong apiVersion", () => {
    const r = parsePolicyYaml(`apiVersion: rampart/v2
kind: Policy
name: Bad Name
mode: deny
extra: 1
block:
  severities: [urgent]
  rules: []
rules:
  RP-C999: block
  RP-C001: maybe
images:
  unscanned: sometimes
  pull: true
`);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual(
      expect.arrayContaining([
        'Unknown key "extra"',
        'apiVersion must be "rampart/v1"',
        "name: lowercase letters, digits and dashes, 1 to 64 characters",
        "mode must be one of: warn, block",
        'Unknown key "block.rules"',
        'block.severities: "urgent" isn\'t one of critical, high, medium, low',
        expect.stringMatching(/^rules: unknown rule "RP-C999"/),
        "rules.RP-C001 must be one of: block, warn, off",
        "images.unscanned must be one of: allow, warn, block",
        'Unknown key "images.pull"',
      ]),
    );
  });

  it("refuses anchors and aliases, duplicate keys, non-mappings and oversized files", () => {
    expect(parsePolicyYaml("a: &x [1]\nb: *x\n").ok).toBe(false);
    expect(parsePolicyYaml("name: a\nname: b\n").ok).toBe(false);
    expect(parsePolicyYaml("- 1\n- 2\n").ok).toBe(false);
    expect(parsePolicyYaml(`# ${"x".repeat(70_000)}\n`).ok).toBe(false);
    expect(validatePolicy(null).ok).toBe(false);
  });

  it("defaults: no block section blocks nothing, no images section allows unscanned", () => {
    const r = parsePolicyYaml("apiVersion: rampart/v1\nkind: Policy\nname: minimal\nmode: warn\n");
    expect(r).toEqual({ ok: true, policy: { name: "minimal", description: null, mode: "warn", block: { severities: [] }, rules: {}, images: { unscanned: "allow" } } });
  });
});

describe("socket proxy verification (the D3 exemption can't be claimed by labels)", () => {
  const labels = { "rampart.self": "true", "rampart.component": "socket-proxy" };
  const official = ["lo119/rampart-socket-proxy@sha256:" + "a".repeat(64)];
  const ok = { labels, repoDigests: official, publishesPorts: false, rampartConnectsThroughIt: true };

  it("verifies the real thing", () => {
    expect(verifySocketProxy(ok)).toEqual({ verified: true, missing: [] });
    expect(verifySocketProxy({ ...ok, repoDigests: ["ghcr.io/abdoul54/rampart-socket-proxy@sha256:" + "b".repeat(64)] }).verified).toBe(true);
  });

  it("labels alone are not enough", () => {
    expect(verifySocketProxy({ ...ok, repoDigests: [] }).verified).toBe(false);
    expect(verifySocketProxy({ ...ok, repoDigests: ["evil/rampart-socket-proxy@sha256:" + "c".repeat(64)] }).verified).toBe(false);
    expect(verifySocketProxy({ ...ok, repoDigests: ["docker.io/lo119/rampart-socket-proxy:0.2"] }).verified).toBe(false);
  });

  it("the official image run by someone else is not enough", () => {
    expect(verifySocketProxy({ ...ok, rampartConnectsThroughIt: false }).missing).toEqual(["Rampart connecting to Docker through it"]);
    expect(verifySocketProxy({ ...ok, publishesPorts: true }).missing).toEqual(["no port published on the host"]);
    expect(verifySocketProxy({ ...ok, labels: { "rampart.self": "true" } }).verified).toBe(false);
  });

  it("normalizes repositories the way Docker writes them", () => {
    expect(repositoryName("lo119/rampart-socket-proxy@sha256:abc")).toBe("docker.io/lo119/rampart-socket-proxy");
    expect(repositoryName("docker.io/lo119/rampart-socket-proxy:0.2")).toBe("docker.io/lo119/rampart-socket-proxy");
    expect(repositoryName("nginx")).toBe("docker.io/library/nginx");
    expect(repositoryName("index.docker.io/lo119/rampart-socket-proxy@sha256:abc")).toBe("docker.io/lo119/rampart-socket-proxy");
    expect(repositoryName("localhost:5000/lo119/rampart-socket-proxy")).toBe("localhost:5000/lo119/rampart-socket-proxy");
    expect(repositoryName("GHCR.IO/Abdoul54/rampart-socket-proxy@sha256:x")).toBe("ghcr.io/abdoul54/rampart-socket-proxy");
    expect(officialProxyDigest(["localhost:5000/lo119/rampart-socket-proxy@sha256:" + "d".repeat(64)])).toBeNull();
  });
});

describe("agent verification (the exemption can't be claimed by labels or the image)", () => {
  const labels = { "rampart.self": "true", "rampart.component": "agent" };
  const ok = { labels, repoDigests: ["lo119/rampart-agent@sha256:" + "a".repeat(64)], publishesPorts: false, isConnectedAgent: true };

  it("verifies the agent this environment is connected through", () => {
    expect(verifyAgent(ok)).toEqual({ verified: true, missing: [] });
    expect(verifyAgent({ ...ok, repoDigests: ["ghcr.io/abdoul54/rampart-agent@sha256:" + "b".repeat(64)] }).verified).toBe(true);
    expect(selfComponent(labels)).toBe("agent");
  });

  it("refuses look-alikes", () => {
    expect(verifyAgent({ ...ok, isConnectedAgent: false }).missing).toEqual(["being the agent connected to Rampart for this environment"]);
    expect(verifyAgent({ ...ok, publishesPorts: true }).missing).toEqual(["no port published on the host"]);
    expect(verifyAgent({ ...ok, repoDigests: ["lo119/rampart-socket-proxy@sha256:" + "c".repeat(64)] }).verified).toBe(false);
    expect(verifyAgent({ ...ok, repoDigests: ["localhost:5000/lo119/rampart-agent@sha256:" + "d".repeat(64)] }).verified).toBe(false);
    expect(verifyAgent({ ...ok, labels: { "rampart.self": "true", "rampart.component": "socket-proxy" } }).verified).toBe(false);
    expect(officialAgentDigest(["docker.io/lo119/rampart-agent:0.7"])).toBeNull();
  });

  it("documents and exempts RP-C002 only", () => {
    const e = documentedException("RP-C002", "agent");
    expect(e).toMatchObject({ exempt: true, link: null });
    expect(e?.reason).toMatch(/agent/);
    for (const ruleId of ["RP-C001", "RP-C008", "RP-C009", "RP-C012", "RP-C014"]) expect(documentedException(ruleId, "agent", { directSocket: true })).toBeNull();
  });
});
