import { schema } from "@rampart/db";
import type { NotificationPayload, Role } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { OutboundError } from "../../lib/outbound/http.ts";
import { waitFor } from "../../test/docker-frames.ts";
import { emptyReport } from "../../test/fake-trivy.ts";
import { createHarness, failingDocker, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { MAX_ATTEMPTS, PAUSE_AFTER_FAILURES, RETRY_DELAYS_MS } from "./service.ts";

const SOCK = "unix:///var/run/a.sock";
const OTHER = "unix:///var/run/b.sock";
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const HOOK = "https://hooks.example.com/rampart/T0K3N-abcdefgh";

type Grant = { role: Role; env?: "a" };
const USERS: Record<string, Grant[]> = {
  admin: [{ role: "admin" }],
  op: [{ role: "operator" }],
  viewer: [{ role: "viewer" }],
  aAdmin: [{ role: "admin", env: "a" }],
};

async function setup(opts: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(opts);
  const engine = new FakeEngine();
  h.docker.set(SOCK, onlineDocker({}, engine));
  h.docker.set(OTHER, onlineDocker({}, new FakeEngine()));
  const a = h.environments.create({ name: "alpha", endpoint: SOCK });
  const b = h.environments.create({ name: "bravo", endpoint: OTHER });
  const cookie: Record<string, string> = {};
  const ids: Record<string, string> = {};
  for (const [name, grants] of Object.entries(USERS)) {
    ids[name] = (await h.createUser(`${name}@example.com`, grants.map((g) => ({ role: g.role, ...(g.env ? { environmentId: a.id } : {}) })))).id;
    cookie[name] = (await h.login(`${name}@example.com`)).cookie;
  }
  const api = (who: string | null, path: string, init: { method?: string; json?: unknown } = {}) =>
    h.request(h.app, `/api${path}`, { ...init, ...(who ? { cookie: cookie[who] } : {}) });
  const createChannel = async (body: Record<string, unknown>) => {
    // Routing tests want every severity; the quiet default ("high") has its own test.
    const res = await api("admin", "/notifications/channels", { json: { name: "ops", minSeverity: "low", ...body } });
    if (res.status !== 201) throw new Error(`create ${res.status}: ${await res.text()}`);
    return (await json(res)) as { channel: Record<string, any>; revealed: Record<string, string> };
  };
  const webhook = (over: Record<string, unknown> = {}) => createChannel({ type: "webhook", events: ["security.user_disabled"], secrets: { url: HOOK }, ...over });
  /** Events in what the fake network received (webhook bodies), oldest first. */
  const sent = () =>
    h.outbound.requests.flatMap((r) => {
      try {
        return (JSON.parse(r.body ?? "{}").events ?? []) as NotificationPayload[];
      } catch {
        return [];
      }
    });
  const deliveries = (channelId: string) => h.db.select().from(schema.notificationDeliveries).all().filter((d) => d.channelId === channelId);
  return { h, engine, a, b, ids, cookie, api, createChannel, webhook, sent, deliveries };
}

describe("permissions", () => {
  it("every notifications route needs a global admin (notifications:manage)", async () => {
    const { api, webhook } = await setup();
    const { channel } = await webhook();
    const routes: [string, string, unknown?][] = [
      ["GET", "/notifications/channels"],
      ["POST", "/notifications/channels", { type: "webhook", name: "x", secrets: { url: HOOK } }],
      ["GET", `/notifications/channels/${channel.id}`],
      ["PATCH", `/notifications/channels/${channel.id}`, { name: "y" }],
      ["DELETE", `/notifications/channels/${channel.id}`, { confirmName: "ops" }],
      ["POST", `/notifications/channels/${channel.id}/resume`],
      ["POST", `/notifications/channels/${channel.id}/test`],
      ["GET", `/notifications/channels/${channel.id}/deliveries`],
      ["GET", "/notifications/settings"],
      ["PUT", "/notifications/settings", { privateHosts: [] }],
    ];
    for (const [method, path, body] of routes) {
      for (const who of ["op", "viewer", "aAdmin"]) {
        expect((await api(who, path, { method, ...(body !== undefined ? { json: body } : {}) })).status, `${who} ${method} ${path}`).toBe(403);
      }
      expect((await api(null, path, { method, ...(body !== undefined ? { json: body } : {}) })).status, `anonymous ${method} ${path}`).toBe(401);
    }
  });
});

describe("channels and their secrets", () => {
  it("secrets are write-only: responses, the DB and the audit log only ever see the last 4 characters", async () => {
    const { h, api, webhook } = await setup();
    const created = await webhook();
    const signing = created.revealed.signingSecret ?? "";
    expect(signing).toMatch(/^whsec_/);
    expect(created.channel).toMatchObject({ type: "webhook", target: "hooks.example.com", secrets: { url: { set: true, last4: "efgh" }, signingSecret: { set: true, last4: signing.slice(-4) } } });
    const id = created.channel.id as string;

    const patched = await api("admin", `/notifications/channels/${id}`, { method: "PATCH", json: { secrets: { url: `${HOOK}-v2` }, minSeverity: "high" } });
    expect(patched.status).toBe(200);
    const patchedBody = await json(patched);
    expect(patchedBody.channel.secrets.url).toEqual({ set: true, last4: "h-v2" });

    const responses = [JSON.stringify(created.channel), await (await api("admin", "/notifications/channels")).text(), await (await api("admin", `/notifications/channels/${id}`)).text(), JSON.stringify(patchedBody)];
    for (const text of responses) {
      expect(text).not.toContain("T0K3N");
      expect(text).not.toContain(signing);
    }
    const row = h.db.select().from(schema.notificationChannels).get();
    expect(JSON.stringify(row)).not.toContain("T0K3N");
    expect(JSON.stringify(row)).not.toContain(signing);
    const audit = h.auditRows().filter((r) => r.action.startsWith("notifications."));
    expect(audit.map((r) => r.action)).toEqual(["notifications.channel_create", "notifications.channel_update"]);
    expect(JSON.stringify(audit)).not.toContain("T0K3N");
    expect(JSON.stringify(audit)).not.toContain(signing);
    expect(audit[0]?.metadata).toMatchObject({ type: "webhook", secretsSet: ["url", "signingSecret"], generated: ["signingSecret"] });
    expect(audit[1]?.metadata).toMatchObject({ changed: ["minSeverity"], secretsChanged: ["url"], from: { minSeverity: "low" }, to: { minSeverity: "high" } });
  });

  it("validates per type: required secrets, URL shapes, unknown fields, environments", async () => {
    const { api, a } = await setup();
    const post = (body: Record<string, unknown>) => api("admin", "/notifications/channels", { json: { name: "x", ...body } });
    expect((await post({ type: "slack", secrets: { webhookUrl: "https://example.com/hook" } })).status).toBe(400);
    expect((await post({ type: "slack", secrets: {} })).status).toBe(400);
    expect((await post({ type: "discord", secrets: { webhookUrl: "https://discord.com/api/webhooks/1/abc" } })).status).toBe(201);
    expect((await post({ type: "webhook", secrets: { url: "https://user:pw@example.com/" } })).status).toBe(400);
    expect((await post({ type: "webhook", secrets: { url: HOOK, token: "x" } })).status).toBe(400);
    expect((await post({ type: "telegram", config: { chatId: "-1001" }, secrets: { botToken: "nope" } })).status).toBe(400);
    expect((await post({ type: "email", config: { host: "smtp.example.com", port: 587, security: "starttls", from: "r@example.com", to: [] } })).status).toBe(400);
    expect((await post({ type: "email", config: { host: "smtp.example.com", port: 587, security: "starttls", from: "r@example.com", to: ["ops@example.com"] } })).status).toBe(201);
    expect((await post({ type: "webhook", secrets: { url: HOOK }, environmentIds: ["nope"] })).status).toBe(400);
    expect((await post({ type: "webhook", secrets: { url: HOOK }, environmentIds: [a.id] })).status).toBe(201);
    const ntfy = await json(await post({ type: "ntfy", config: { serverUrl: "https://ntfy.sh" }, secrets: { topic: "rampart-alerts-x1", token: "tk_0123456789abcd" } }));
    // A required secret can't be cleared; an optional one can.
    expect((await api("admin", `/notifications/channels/${ntfy.channel.id}`, { method: "PATCH", json: { secrets: { topic: null } } })).status).toBe(400);
    const cleared = await json(await api("admin", `/notifications/channels/${ntfy.channel.id}`, { method: "PATCH", json: { secrets: { token: null } } }));
    expect(cleared.channel.secrets.token).toEqual({ set: false, last4: null });
  });

  it("delete needs the channel's name typed, and is audited", async () => {
    const { h, api, webhook } = await setup();
    const { channel } = await webhook();
    expect((await api("admin", `/notifications/channels/${channel.id}`, { method: "DELETE", json: { confirmName: "nope" } })).status).toBe(400);
    expect((await api("admin", `/notifications/channels/${channel.id}`, { method: "DELETE", json: { confirmName: "ops" } })).status).toBe(200);
    expect(h.auditRows().at(-1)).toMatchObject({ action: "notifications.channel_delete", outcome: "success", metadata: expect.objectContaining({ name: "ops", type: "webhook" }) });
  });
});

describe("routing, dedupe and digest", () => {
  it("a new channel is quiet by default: minimum severity high, so medium and low events aren't sent", async () => {
    const { h, api, ids, sent } = await setup();
    const res = await api("admin", "/notifications/channels", { json: { name: "quiet", type: "webhook", events: ["security.user_disabled", "security.admin_grant"], secrets: { url: HOOK } } });
    expect(res.status).toBe(201);
    expect((await json(res)).channel).toMatchObject({ minSeverity: "high" });
    // user_disabled is medium: filtered. admin_grant is high: sent.
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    h.notifications.emit({ type: "security.admin_grant", userId: ids.op ?? "", environmentId: null, actorId: null, via: "grant" });
    await h.notifications.tick();
    expect(sent().map((e) => e.type)).toEqual(["security.admin_grant"]);
  });

  it("routes by event type, minimum severity and environment (global events pass the filter)", async () => {
    const { h, a, b, ids, createChannel } = await setup();
    const narrow = await createChannel({ name: "narrow", type: "webhook", secrets: { url: HOOK }, events: ["finding.new", "audit.chain_failed"], minSeverity: "critical", environmentIds: [a.id] });
    const wide = await createChannel({ name: "wide", type: "webhook", secrets: { url: HOOK }, events: ["finding.new"] });
    const off = await createChannel({ name: "off", type: "webhook", secrets: { url: HOOK }, events: ["finding.new"], enabled: false });
    const f = (envId: string, severity: "critical" | "high", id: string) => h.notifications.emit({ type: "finding.new", envId, severity, findings: [{ id, ruleId: "RP-C001", subject: "shop/web" }] });
    f(a.id, "high", "1");
    f(b.id, "critical", "2");
    f(a.id, "critical", "3");
    // Global and critical: passes the environment filter. A medium event doesn't pass "critical".
    h.notifications.emit({ type: "audit.chain_failed", rows: 3, brokenAt: { id: "x", seq: 2, reason: "hash_mismatch" }, trigger: "scheduled" });
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: ids.admin ?? null });
    const titles = (id: string) => h.db.select().from(schema.notificationDeliveries).all().filter((d) => d.channelId === id).map((d) => d.title);
    expect(titles(narrow.channel.id)).toEqual(["1 new critical finding on alpha", "Audit log verification failed"]);
    expect(titles(wide.channel.id)).toEqual(["1 new high finding on alpha", "1 new critical finding on bravo", "1 new critical finding on alpha"]);
    expect(titles(off.channel.id)).toEqual([]);
  });

  it("drops repeats of the same event within its window", async () => {
    const { h, ids, webhook, deliveries } = await setup();
    const { channel } = await webhook();
    const disabled = () => h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    disabled();
    disabled();
    expect(deliveries(channel.id)).toHaveLength(1);
    h.clock.now += 61 * 60_000;
    disabled();
    expect(deliveries(channel.id)).toHaveLength(2);
  });

  it("digest mode batches into one message when due; critical and security events go at once", async () => {
    const { h, a, ids, webhook, sent, deliveries } = await setup();
    const { channel } = await webhook({ events: ["finding.new", "security.user_disabled"], digestMinutes: 15 });
    for (let i = 0; i < 3; i++) h.notifications.emit({ type: "finding.new", envId: a.id, severity: "high", findings: [{ id: `f${i}`, ruleId: "RP-C002", subject: `s${i}` }] });
    expect(deliveries(channel.id)).toMatchObject([{ status: "collecting", eventIds: expect.any(Array), title: "Digest: 3 events" }]);
    h.notifications.emit({ type: "finding.new", envId: a.id, severity: "critical", findings: [{ id: "c1", ruleId: "RP-C001", subject: "x" }] });
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    await h.notifications.tick();
    expect(sent().map((e) => e.type)).toEqual(["finding.new", "security.user_disabled"]);
    expect(sent()[0]?.severity).toBe("critical");
    h.clock.now += 15 * 60_000;
    await h.notifications.tick();
    const last = JSON.parse(h.outbound.requests.at(-1)?.body ?? "{}");
    expect(last.kind).toBe("digest");
    expect(last.events.map((e: NotificationPayload) => e.title)).toEqual(["1 new high finding on alpha", "1 new high finding on alpha", "1 new high finding on alpha"]);
    expect(h.outbound.requests).toHaveLength(3);
  });

  it("links point at BETTER_AUTH_URL", async () => {
    const { h, a, webhook, sent } = await setup();
    await webhook({ events: ["finding.new"] });
    h.notifications.emit({ type: "finding.new", envId: a.id, severity: "high", findings: [{ id: "f1", ruleId: "RP-C002", subject: "s" }] });
    await h.notifications.tick();
    expect(sent()[0]?.link).toBe(`http://localhost:3000/env/${a.id}/posture?finding=f1`);
  });
});

describe("delivery", () => {
  it("retries with backoff, then fails for good", async () => {
    const { h, ids, webhook, deliveries } = await setup();
    const { channel } = await webhook();
    h.outbound.handler = () => ({ status: 503, headers: {}, body: "busy" });
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    await h.notifications.tick();
    expect(deliveries(channel.id)[0]).toMatchObject({ status: "pending", attempts: 1, error: "HTTP 503: busy", responseStatus: 503, nextAttemptAt: new Date(h.clock.now + RETRY_DELAYS_MS[0]!) });
    for (const delay of RETRY_DELAYS_MS) {
      h.clock.now += delay - 1;
      await h.notifications.tick();
      h.clock.now += 1;
      await h.notifications.tick();
    }
    expect(h.outbound.requests).toHaveLength(MAX_ATTEMPTS);
    expect(deliveries(channel.id)[0]).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(h.notifications.get(channel.id).consecutiveFailures).toBe(1);
  });

  it("honours Retry-After (capped at an hour); a 4xx fails at once", async () => {
    const { h, ids, webhook, deliveries } = await setup();
    const { channel } = await webhook();
    h.outbound.handler = () => ({ status: 429, headers: { "retry-after": "600" }, body: "" });
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    await h.notifications.tick();
    expect(deliveries(channel.id)[0]?.nextAttemptAt).toEqual(new Date(h.clock.now + 600_000));
    h.outbound.handler = () => ({ status: 410, headers: {}, body: "gone" });
    h.notifications.emit({ type: "security.user_disabled", userId: ids.viewer ?? "", actorId: null });
    await h.notifications.tick();
    expect(deliveries(channel.id)[1]).toMatchObject({ status: "failed", attempts: 1, error: "HTTP 410: gone" });
  });

  it("errors never carry a secret", async () => {
    const { h, ids, webhook, deliveries } = await setup();
    const { channel } = await webhook();
    h.outbound.handler = (req) => {
      throw new OutboundError(`ECONNRESET: socket hang up calling ${req.url}`, false);
    };
    h.notifications.emit({ type: "security.user_disabled", userId: ids.op ?? "", actorId: null });
    await h.notifications.tick();
    const error = deliveries(channel.id)[0]?.error ?? "";
    expect(error).toContain("[secret]");
    expect(error).not.toContain("T0K3N");
  });

  it(`pauses a channel after ${PAUSE_AFTER_FAILURES} failed deliveries in a row, tells the other channels, and resumes`, async () => {
    const { h, api, webhook, createChannel, deliveries } = await setup();
    const { channel } = await webhook();
    const other = await createChannel({ name: "pager", type: "ntfy", config: { serverUrl: "https://ntfy.example.com" }, secrets: { topic: "pager-x" }, events: ["notifications.channel_paused"] });
    h.outbound.handler = (req) => (req.url === HOOK ? { status: 404, headers: {}, body: "" } : { status: 200, headers: {}, body: "" });
    const users = await Promise.all(Array.from({ length: PAUSE_AFTER_FAILURES + 1 }, (_, i) => h.createUser(`u${i}@example.com`)));
    for (const u of users.slice(0, PAUSE_AFTER_FAILURES)) {
      h.notifications.emit({ type: "security.user_disabled", userId: u.id, actorId: null });
      await h.notifications.tick();
    }
    const view = h.notifications.get(channel.id);
    expect(view.paused?.reason).toMatch(/^5 deliveries in a row failed\. Last error: HTTP 404/);
    expect(deliveries(other.channel.id)).toMatchObject([{ status: "sent", title: "Notification channel ops paused" }]);
    expect(h.auditRows().at(-1)).toMatchObject({ action: "notifications.channel_pause", userId: null, metadata: expect.objectContaining({ actor: "system", failures: 5 }) });
    expect((await json(await api("admin", "/notifications/settings"))).settings.pausedChannels).toBe(1);

    // Paused: nothing more is queued for it.
    h.notifications.emit({ type: "security.user_disabled", userId: users[PAUSE_AFTER_FAILURES]?.id ?? "", actorId: null });
    expect(deliveries(channel.id)).toHaveLength(PAUSE_AFTER_FAILURES);

    const resumed = await api("admin", `/notifications/channels/${channel.id}/resume`, { method: "POST" });
    expect((await json(resumed)).channel).toMatchObject({ paused: null, consecutiveFailures: 0 });
    expect(h.auditRows().at(-1)).toMatchObject({ action: "notifications.channel_resume", outcome: "success" });
  });

  it("Send test: delivers now, logs it as a test, audits it, and doesn't count towards pausing", async () => {
    const { h, api, webhook } = await setup();
    const { channel } = await webhook();
    const ok = await json(await api("admin", `/notifications/channels/${channel.id}/test`, { method: "POST" }));
    expect(ok).toMatchObject({ ok: true, delivery: { status: "sent", test: true, title: "Test message", responseStatus: 200 } });
    expect(JSON.parse(h.outbound.requests[0]?.body ?? "{}")).toMatchObject({ kind: "test", events: [{ type: "notifications.test", title: "Test message for ops" }] });
    h.outbound.handler = () => ({ status: 500, headers: {}, body: "nope" });
    const bad = await json(await api("admin", `/notifications/channels/${channel.id}/test`, { method: "POST" }));
    expect(bad).toMatchObject({ ok: false, delivery: { status: "failed", error: "HTTP 500: nope", attempts: 1 } });
    expect(h.notifications.get(channel.id).consecutiveFailures).toBe(0);
    const log = await json(await api("admin", `/notifications/channels/${channel.id}/deliveries`));
    expect(log.deliveries.map((d: { status: string }) => d.status)).toEqual(["failed", "sent"]);
    expect(h.auditRows().filter((r) => r.action === "notifications.channel_test").map((r) => r.metadata)).toEqual([
      expect.objectContaining({ ok: true, responseStatus: 200, error: null }),
      expect.objectContaining({ ok: false, responseStatus: 500, error: "HTTP 500: nope" }),
    ]);
  });
});

describe("outbound settings and the SSRF guard", () => {
  it("the allowlist is validated and audited; settings show the public URL and what's always blocked", async () => {
    const { h, api } = await setup({ dockerHost: "tcp://socket-proxy:2375" });
    expect((await api("admin", "/notifications/settings", { method: "PUT", json: { privateHosts: ["not a host!"] } })).status).toBe(400);
    // Only private ranges can be opened: loopback, link-local, metadata and public entries are refused, with the reason.
    for (const [entry, reason] of [
      ["127.0.0.1", /loopback/],
      ["169.254.169.254", /link-local/],
      ["localhost", /loopback name/],
      ["metadata.google.internal", /metadata/],
      ["10.0.0.0/7", /isn't a private range/],
      ["8.8.8.8", /isn't a private range/],
      ["::1", /loopback/],
    ] as const) {
      const bad = await api("admin", "/notifications/settings", { method: "PUT", json: { privateHosts: ["10.0.0.0/8", entry] } });
      expect(bad.status, entry).toBe(400);
      expect(JSON.stringify(await bad.json()), entry).toMatch(reason);
    }
    const res = await json(await api("admin", "/notifications/settings", { method: "PUT", json: { privateHosts: ["NTFY.lan", "10.0.0.0/8", "fd00::/8"] } }));
    expect(res.settings).toMatchObject({ privateHosts: ["ntfy.lan", "10.0.0.0/8", "fd00::/8"], publicUrl: "http://localhost:3000" });
    expect(res.settings.alwaysBlocked).toContain("socket-proxy:2375: the Docker endpoint Rampart uses (DOCKER_HOST)");
    expect(h.auditRows().at(-1)).toMatchObject({ action: "notifications.settings_update", metadata: expect.objectContaining({ before: [], after: ["ntfy.lan", "10.0.0.0/8", "fd00::/8"] }) });
    // Not part of the generic settings route.
    expect((await json(await api("admin", "/settings"))).settings).not.toHaveProperty("notifications.private_hosts");
  });

  it("allowlisting 172.16.0.0/12 doesn't open the socket proxy: a webhook at its address and port is blocked, with the reason", async () => {
    const { h, api, webhook } = await setup({ dockerHost: "tcp://socket-proxy:2375", realOutbound: true });
    h.dns.set("socket-proxy", ["172.18.0.2"]);
    await api("admin", "/notifications/settings", { method: "PUT", json: { privateHosts: ["172.16.0.0/12"] } });
    for (const url of ["http://172.18.0.2:2375/containers/json", "http://socket-proxy:2375/v1.47/containers/json"]) {
      const { channel } = await webhook({ name: url.slice(7, 19), secrets: { url } });
      const res = await json(await api("admin", `/notifications/channels/${channel.id}/test`, { method: "POST" }));
      expect(res.ok).toBe(false);
      expect(res.delivery.error).toMatch(/^Blocked: (172\.18\.0\.2|socket-proxy):2375 is the Docker endpoint Rampart uses \(DOCKER_HOST\)$/);
    }
    // An environment's endpoint too, as soon as it exists.
    h.environments.create({ name: "edge", endpoint: "tcp://172.20.0.9:2376" });
    const { channel } = await webhook({ name: "edge", secrets: { url: "http://172.20.0.9:2376/" } });
    const res = await json(await api("admin", `/notifications/channels/${channel.id}/test`, { method: "POST" }));
    expect(res.delivery.error).toBe('Blocked: 172.20.0.9:2376 is the Docker endpoint of environment "edge"');
    // Metadata and loopback, whatever the allowlist.
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://[::ffff:127.0.0.1]:3000/api/health"]) {
      const { channel: c } = await webhook({ name: url.slice(7, 20), secrets: { url } });
      expect((await json(await api("admin", `/notifications/channels/${c.id}/test`, { method: "POST" }))).delivery.error).toMatch(/^Blocked: /);
    }
  });
});

describe("event sources", () => {
  it("posture: new critical findings, once, with no env values in the message", async () => {
    const { h, a, engine, webhook, sent } = await setup();
    await webhook({ events: ["finding.new"] });
    engine.add({ name: "web", image: "nginx:1.27", privileged: true, env: ["DB_PASSWORD=hunter2-super-secret"], labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "web" } });
    await h.evaluator.evaluate(a.id);
    await h.evaluator.evaluate(a.id);
    await h.notifications.tick();
    const events = sent();
    // One message for the evaluation's critical findings; the second evaluation found nothing new.
    expect(events.map((e) => [e.type, e.severity])).toEqual([["finding.new", "critical"]]);
    expect(events[0]?.lines).toContain("RP-C001 on shop/web");
    expect(JSON.stringify(h.outbound.requests)).not.toContain("hunter2");
  });

  it("stacks and policies: blocked deploy, break-glass, weaker policies", async () => {
    const { h, a, api, webhook, sent } = await setup();
    await webhook({ events: ["deploy.blocked", "policy.break_glass", "policy.weakened"] });
    await api("admin", `/environments/${a.id}/policy`, { method: "PUT", json: { policyId: "strict" } });
    const stack = (await json(await api("admin", `/environments/${a.id}/stacks`, { json: { name: "shop", composeYaml: "services:\n  web:\n    image: nginx:1.27\n    privileged: true\n    environment:\n      DB_PASSWORD: hunter2-super-secret\n" } }))).stack;
    const check = (await json(await api("admin", `/environments/${a.id}/stacks/${stack.id}/check`, { method: "POST" }))).result;
    const acknowledgedFindings = check.gate.counts.blocking + check.gate.counts.warning;
    expect((await api("admin", `/environments/${a.id}/stacks/${stack.id}/deploy`, { json: { acknowledgedFindings } })).status).toBe(409);
    const blockingKeys = check.gate.items.filter((i: { status: string }) => i.status === "blocking").map((i: { key: string }) => i.key);
    const reason = "Vendor appliance needs it until the Q1 upgrade lands";
    expect((await api("admin", `/environments/${a.id}/stacks/${stack.id}/deploy`, { json: { acknowledgedFindings, override: { reason, blockingKeys } } })).status).toBe(202);
    await waitFor(() => h.stacks.jobs.latest(stack.id)?.status !== "running", 3000, "deploy");
    await api("admin", `/environments/${a.id}/policy`, { method: "PUT", json: { policyId: "baseline", reason } });
    await h.notifications.tick();
    const events = sent();
    expect(events.map((e) => e.type)).toEqual(["deploy.blocked", "policy.break_glass", "policy.weakened"]);
    expect(events[0]).toMatchObject({ title: "Deploy of shop blocked by strict", link: `http://localhost:3000/env/${a.id}/stacks/${stack.id}` });
    expect(events[0]?.lines.some((l) => l.includes("RP-C001"))).toBe(true);
    expect(events[1]?.summary).toContain(reason);
    expect(events[2]).toMatchObject({ title: "alpha now uses a weaker policy (baseline)" });
    expect(JSON.stringify(h.outbound.requests)).not.toContain("hunter2");
  });

  it("users: admin grants, 2FA resets and disabled accounts", async () => {
    const { ids, api, webhook, sent, h } = await setup();
    await webhook({ events: ["security.admin_grant", "security.2fa_reset", "security.user_disabled"] });
    await api("admin", `/users/${ids.op}/grants`, { json: { role: "admin", environmentId: null } });
    await api("admin", `/users/${ids.viewer}/grants`, { json: { role: "operator", environmentId: null } });
    await api("admin", `/users/${ids.viewer}/two-factor/reset`, { json: { confirm: "viewer@example.com" } });
    await api("admin", `/users/${ids.viewer}/disable`, { json: { confirm: "viewer@example.com" } });
    await h.notifications.tick();
    expect(sent().map((e) => [e.type, e.title])).toEqual([
      ["security.admin_grant", "op is now an admin on every environment"],
      ["security.2fa_reset", "Two-factor reset for viewer"],
      ["security.user_disabled", "viewer was disabled"],
    ]);
    expect(sent()[0]?.summary).toBe("admin (admin@example.com) gave op (op@example.com) the admin role on every environment.");
  });

  // Each failed sign-in is a real scrypt verify, so the two halves are separate tests.
  it("failed sign-ins: made-up accounts don't count", async () => {
    const { h, webhook, sent } = await setup();
    await webhook({ events: ["security.failed_logins"] });
    for (let i = 0; i < 5; i++) await h.login("ghost@example.com", "wrong-password-123");
    await h.notifications.tick();
    expect(sent()).toEqual([]);
  });

  it("failed sign-ins: five on one real account within 15 minutes", async () => {
    const { h, webhook, sent } = await setup();
    await webhook({ events: ["security.failed_logins"] });
    for (let i = 0; i < 4; i++) await h.login("admin@example.com", "wrong-password-123");
    await h.notifications.tick();
    expect(sent()).toEqual([]);
    await h.login("admin@example.com", "wrong-password-123");
    await h.notifications.tick();
    expect(sent()).toMatchObject([{ type: "security.failed_logins", title: "5 failed sign-ins for admin@example.com", lines: ["from 203.0.113.10"] }]);
  });

  it("failed sign-ins: hitting the sign-in rate limit", async () => {
    const { h, webhook, sent } = await setup({ rateLimit: true });
    await webhook({ events: ["security.failed_logins"] });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await h.login("ghost@example.com", "wrong-password-123", h.app)).res.status);
    expect(statuses).toContain(429);
    await h.notifications.tick();
    expect(sent().map((e) => e.title)).toContain("Sign-in rate limit hit from 203.0.113.10");
  });

  it("environments: offline after two failed checks, back online once", async () => {
    const { h, a, webhook, sent } = await setup();
    await webhook({ events: ["environment.offline", "environment.online"] });
    h.docker.set(SOCK, failingDocker(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
    await h.monitor.checkAll();
    await h.notifications.tick();
    expect(sent()).toEqual([]);
    await h.monitor.checkAll();
    await h.monitor.checkAll();
    h.docker.set(SOCK, onlineDocker());
    await h.monitor.checkAll();
    await h.notifications.tick();
    expect(sent().map((e) => [e.type, e.environment?.id])).toEqual([
      ["environment.offline", a.id],
      ["environment.online", a.id],
    ]);
  });

  it("audit: a broken chain, found by the scheduled check or by Verify", async () => {
    const { h, api, webhook, sent } = await setup();
    await webhook({ events: ["audit.chain_failed"] });
    h.db.$client.exec("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;");
    const rows = h.auditRows();
    h.db.$client.prepare("UPDATE audit_log SET action = 'nothing.to.see' WHERE id = ?").run(rows[1]?.id);
    await h.notify.auditWatch.check();
    await h.notifications.tick();
    expect(sent()).toMatchObject([{ type: "audit.chain_failed", severity: "critical", title: "Audit log verification failed", data: { reason: "hash_mismatch", trigger: "scheduled" } }]);
    // Verify finds the same break: not sent twice.
    expect((await api("admin", "/audit/verify", { method: "POST" })).status).toBe(200);
    await h.notifications.tick();
    expect(sent()).toHaveLength(1);
  });

  it("scanner: new fixable critical CVEs and secrets (not again on a rescan), failing DB updates", async () => {
    const { h, a, engine, webhook, sent } = await setup();
    await webhook({ events: ["cve.fixable_critical", "image.secret", "scanner.db_update_failed"] });
    const image = engine.resources.addImage({ tags: ["shop/api:1"], size: 1_000 });
    const vuln = (cveId: string, severity: "critical" | "high", fixedVersion: string | null) => ({ cveId, pkgName: "openssl", pkgPath: null, target: "alpine 3.20", installedVersion: "3.0.1", fixedVersion, severity, title: null });
    h.trivy.reports.set(image, {
      ...emptyReport(),
      vulnerabilities: [vuln("CVE-2026-0001", "critical", "3.0.2"), vuln("CVE-2026-0002", "critical", null), vuln("CVE-2026-0003", "high", "3.0.2")],
      secrets: [{ path: "/app/.env", layerDiffId: null, ruleId: "aws-access-key-id", category: "AWS", title: "AWS Access Key ID", severity: "critical" }],
    });
    const scan = async () => {
      h.scanner.request(a.id, image, "manual", { force: true });
      await waitFor(() => h.scanner.queue.size.running === 0 && h.scanner.queue.size.waiting === 0, 3000, "scan");
    };
    await scan();
    await scan();
    h.trivy.downloadError = "unauthorized: https://user:hunter2@mirror.example/trivy-db";
    await h.scanner.updateDb({ manual: false });
    await h.notifications.tick();
    expect(sent().map((e) => [e.type, e.title])).toEqual([
      ["cve.fixable_critical", "1 new fixable critical CVE in shop/api:1"],
      ["image.secret", "1 secret found in shop/api:1"],
      ["scanner.db_update_failed", "Trivy vulnerability DB update failing"],
    ]);
    expect(sent()[0]?.lines).toEqual(["CVE-2026-0001 in openssl 3.0.1, fixed in 3.0.2"]);
    expect(sent()[1]?.link).toBe(`http://localhost:3000/env/${a.id}/vulnerabilities/${image.replace("sha256:", "")}?tab=secrets`);
    expect(JSON.stringify(h.outbound.requests)).not.toContain("hunter2");
  });
});
