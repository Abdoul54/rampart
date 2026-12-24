import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, eq, runMigrations, schema, seedRoles } from "@rampart/db";
import type { AgentEnrollmentView } from "@rampart/shared";
import {
  AGENT_CLOSE,
  type AgentConnection,
  AgentConnectError,
  type AgentKey,
  connectAgent,
  enrollAgent,
  fingerprint,
  generateEd25519,
  signWith,
  spkiPin,
  transcripts,
  TUNNEL_PROTOCOL,
  verifySignature,
} from "@rampart/tunnel";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createSelfSigned } from "../../lib/x509.ts";
import { createHarness, FakeEngine, type Harness, onlineDocker, PASSWORD } from "../../test/harness.ts";
import { createBackup } from "../backup/backup.ts";
import { IDENTITY_KEY_FILE, RampartIdentity } from "./identity.ts";
import { rotateIdentity } from "./rotate.ts";

const ADMIN = "ada@example.com";
const FACTS = { version: "0.7.0", mode: "full" as const, hostname: "edge-1" };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function newKey(): AgentKey {
  const { privateKeyPem, publicKey } = generateEd25519();
  return { privateKeyPem, publicKey };
}

async function adminCookie(h: Harness): Promise<string> {
  await h.createUser(ADMIN, [{ role: "admin" }]);
  return (await h.login(ADMIN, PASSWORD)).cookie;
}

async function createAgentEnv(h: Harness, cookie: string, body: Record<string, unknown> = { name: "edge", trust: "system" }) {
  const res = await h.request(h.app, "/api/environments/agents", { json: body, cookie });
  expect(res.status).toBe(201);
  return (await res.json()) as { environment: { id: string; name: string; type: string; endpoint?: string; endpointKind: string }; enrollment: AgentEnrollmentView };
}

function enrollBody(token: string, key: AgentKey, overrides: Record<string, unknown> = {}) {
  return {
    token,
    publicKey: key.publicKey,
    protocol: TUNNEL_PROTOCOL,
    agent: FACTS,
    signature: signWith(key.privateKeyPem, transcripts.enroll(token, key.publicKey)),
    ...overrides,
  };
}

function enroll(h: Harness, body: unknown, ip?: string) {
  return h.request(h.app, "/api/agents/enroll", { json: body, ...(ip ? { ip } : {}) });
}

describe("agent environments: creating and enrolling", () => {
  it("creates an agent environment with a one-time token, a managed endpoint and a socket of its own", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment, enrollment } = await createAgentEnv(h, cookie);

    expect(environment).toMatchObject({ name: "edge", type: "agent", endpointKind: "agent" });
    expect(environment.endpoint).toBe(`unix://${h.agentsWiring.tunnels.socketPath(environment.id)}`);
    expect(enrollment.token).toMatch(/^rpa_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(enrollment).toMatchObject({ url: "https://rampart.test:9443", trust: { mode: "system" } });
    expect(enrollment.identityFingerprint).toBe(h.agentsWiring.identity.current().fingerprint);
    expect(Date.parse(enrollment.expiresAt) - h.clock.now).toBe(60 * 60_000);

    // Only the secret's hash is stored.
    const [row] = h.db.select().from(schema.agentEnrollments).all();
    expect(JSON.stringify(row)).not.toContain(enrollment.token.split(".")[1]);

    // The local endpoint: a unix socket, mode 600.
    await expect.poll(() => {
      try {
        return statSync(h.agentsWiring.tunnels.socketPath(environment.id)).isSocket();
      } catch {
        return false;
      }
    }).toBe(true);
    expect(statSync(h.agentsWiring.tunnels.socketPath(environment.id)).mode & 0o777).toBe(0o600);
    cleanups.push(() => h.agentsWiring.tunnels.stop());

    const view = await (await h.request(h.app, `/api/environments/${environment.id}/agent`, { cookie })).json();
    expect(view.agent).toMatchObject({ state: "pending", connected: false, enrollmentExpiresAt: enrollment.expiresAt });
  });

  it("pins Rampart's certificate by default, and refuses to when Rampart doesn't serve TLS itself", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const refused = await h.request(h.app, "/api/environments/agents", { json: { name: "edge" }, cookie });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.message).toMatch(/system trust store/);

    h.tlsState.pins = ["sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="];
    const { enrollment } = await createAgentEnv(h, cookie, { name: "edge" });
    expect(enrollment.trust).toEqual({ mode: "pin", pins: h.tlsState.pins });
    cleanups.push(() => h.agentsWiring.tunnels.stop());
  });

  it("gives admins the defaults for a new agent: Rampart's address, identity, current pins and version", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const get = async (c: string) => h.request(h.app, "/api/environments/agents/setup", { cookie: c });
    const before = await (await get(cookie)).json();
    expect(before.setup).toEqual({
      url: "https://rampart.test:9443",
      identityFingerprint: h.agentsWiring.identity.current().fingerprint,
      pins: null,
      version: "test",
    });
    h.tlsState.pins = ["sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="];
    expect((await (await get(cookie)).json()).setup.pins).toEqual(h.tlsState.pins);

    await h.createUser("op@example.com", [{ role: "operator" }]);
    expect((await get((await h.login("op@example.com")).cookie)).status).toBe(403);
  });

  it("needs environments:manage to create or re-enroll; viewers see the agent without its address or key", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    await h.createUser("vic@example.com", [{ role: "viewer" }]);
    const viewer = (await h.login("vic@example.com")).cookie;

    expect((await h.request(h.app, "/api/environments/agents", { json: { name: "x", trust: "system" }, cookie: viewer })).status).toBe(403);
    expect((await h.request(h.app, `/api/environments/${environment.id}/agent/enrollment`, { json: {}, cookie: viewer })).status).toBe(403);

    const key = newKey();
    const { enrollment } = await (await h.request(h.app, `/api/environments/${environment.id}/agent/enrollment`, { json: { trust: "system" }, cookie })).json();
    expect((await enroll(h, enrollBody(enrollment.token, key))).status).toBe(201);
    const seen = await (await h.request(h.app, `/api/environments/${environment.id}/agent`, { cookie: viewer })).json();
    expect(seen.agent).toMatchObject({ state: "enrolled", mode: "full", version: "0.7.0", remoteAddress: null, keyFingerprint: null, enrollmentExpiresAt: null });
    const admin = await (await h.request(h.app, `/api/environments/${environment.id}/agent`, { cookie })).json();
    expect(admin.agent.keyFingerprint).toBe(fingerprint(key.publicKey));
  });

  it("enrolls once: registers the key, signs the answer with Rampart's identity, and audits without the token", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment, enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const key = newKey();

    const res = await enroll(h, enrollBody(enrollment.token, key));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.environment).toEqual({ id: environment.id, name: "edge" });
    const identity = h.agentsWiring.identity.current();
    expect(body.identity).toEqual({ publicKey: identity.publicKey });
    expect(verifySignature(identity.publicKey, transcripts.enrolled(environment.id, key.publicKey), body.signature)).toBe(true);

    const agent = h.db.select().from(schema.agents).where(eq(schema.agents.environmentId, environment.id)).get();
    expect(agent).toMatchObject({ publicKey: key.publicKey, keyFingerprint: fingerprint(key.publicKey), mode: "full", hostname: "edge-1", revokedAt: null });

    // Single use.
    const again = await enroll(h, enrollBody(enrollment.token, newKey()));
    expect(again.status).toBe(401);

    const rows = h.auditRows().filter((r) => r.action === "agents.enroll");
    expect(rows[0]).toMatchObject({ userId: null, targetRef: environment.id, metadata: { outcome: "success", keyFingerprint: fingerprint(key.publicKey) } });
    expect(JSON.stringify(h.auditRows())).not.toContain(enrollment.token.split(".")[1]);
  });

  it("refuses an expired token, a wrong secret, an unknown id and garbage with the same answer", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const [id, secret] = enrollment.token.slice(4).split(".") as [string, string];
    const flipped = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;

    const answers: { status: number; body: string }[] = [];
    for (const token of [`rpa_${id}.${flipped}`, `rpa_${"x".repeat(22)}.${secret}`, "nonsense"]) {
      const res = await enroll(h, enrollBody(token, newKey()), `198.51.100.${answers.length + 1}`);
      answers.push({ status: res.status, body: await res.text() });
    }
    h.clock.now += 60 * 60_000;
    const late = await enroll(h, enrollBody(enrollment.token, newKey()), "198.51.100.9");
    answers.push({ status: late.status, body: await late.text() });

    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([401]));
    expect(new Set(answers.map((a) => a.body)).size).toBe(1);
  });

  it("doesn't spend the token on a bad signature or an incompatible protocol", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const key = newKey();
    const other = newKey();

    const forged = enrollBody(enrollment.token, key, { signature: signWith(other.privateKeyPem, transcripts.enroll(enrollment.token, key.publicKey)) });
    expect((await enroll(h, forged)).status).toBe(400);
    const old = await enroll(h, enrollBody(enrollment.token, key, { protocol: TUNNEL_PROTOCOL + 5 }));
    expect(old.status).toBe(409);
    expect((await old.json()).error.message).toMatch(/protocol/);

    expect((await enroll(h, enrollBody(enrollment.token, key))).status).toBe(201);
  });

  it("issuing a new token voids the unused one", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment, enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const res = await h.request(h.app, `/api/environments/${environment.id}/agent/enrollment`, { json: { trust: "system" }, cookie });
    expect(res.status).toBe(201);
    const next = (await res.json()).enrollment as AgentEnrollmentView;

    expect((await enroll(h, enrollBody(enrollment.token, newKey()))).status).toBe(401);
    expect((await enroll(h, enrollBody(next.token, newKey()))).status).toBe(201);
    expect(h.auditRows().some((r) => r.action === "agents.enrollment_issued" && r.targetRef === environment.id)).toBe(true);
  });

  it("rate limits enrollment per IP and keeps bad tokens from flooding the audit log", async () => {
    const h = createHarness({ enrollLimit: { max: 5, windowMs: 60_000 } });
    const cookie = await adminCookie(h);
    await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());

    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await enroll(h, enrollBody(`rpa_${"a".repeat(22)}.${"b".repeat(43)}`, newKey()), "198.51.100.7")).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    // Another address isn't affected.
    expect((await enroll(h, enrollBody(`rpa_${"a".repeat(22)}.${"b".repeat(43)}`, newKey()), "198.51.100.8")).status).toBe(401);

    // One audit row per source per minute, then a count of what was dropped.
    const failures = () => h.auditRows().filter((r) => r.ip === "198.51.100.7" && (r.metadata as { outcome?: string }).outcome === "failure");
    expect(failures()).toHaveLength(1);
    h.clock.now += 61_000;
    await enroll(h, enrollBody(`rpa_${"a".repeat(22)}.${"b".repeat(43)}`, newKey()), "198.51.100.7");
    expect(failures()).toHaveLength(2);
    expect(failures()[1]?.metadata).toMatchObject({ suppressedSinceLastRow: 7 });
  });
});

describe("Rampart's identity key", () => {
  it("is created with mode 600, survives a restart, and is never returned by the API", async () => {
    const h = createHarness();
    const path = h.agentsWiring.identity.path;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const pem = readFileSync(path, "utf8");
    const secretPart = pem.split("\n")[1] ?? "";
    expect(secretPart.length).toBeGreaterThan(20);

    const again = new RampartIdentity(join(path, ".."));
    expect(again.ensure()).toEqual({ created: false });
    expect(again.current().fingerprint).toBe(h.agentsWiring.identity.current().fingerprint);

    const cookie = await adminCookie(h);
    const { environment, enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const responses = [
      JSON.stringify({ enrollment }),
      await (await h.request(h.app, "/api/environments", { cookie })).text(),
      await (await h.request(h.app, `/api/environments/${environment.id}`, { cookie })).text(),
      await (await h.request(h.app, `/api/environments/${environment.id}/agent`, { cookie })).text(),
      await (await enroll(h, enrollBody(enrollment.token, newKey()))).text(),
    ];
    for (const text of responses) {
      expect(text).not.toContain(secretPart);
      expect(text).not.toContain("PRIVATE KEY");
    }
  });

  it("refuses to start over a key file that doesn't load (replacing it would cut every agent off)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-id-"));
    const identity = new RampartIdentity(dir);
    identity.ensure();
    const broken = new RampartIdentity(dir);
    // A truncated file: not silently regenerated.
    writeFileSync(identity.path, "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
    expect(() => broken.ensure()).toThrow(/doesn't load/);
  });

  it("is in backups, with mode 600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-bk-"));
    const dbPath = join(dir, "rampart.db");
    const db = createDb(dbPath);
    runMigrations(db);
    seedRoles(db);
    db.$client.close();
    const identity = new RampartIdentity(dir);
    identity.ensure();

    const { files } = await createBackup({ databasePath: dbPath, dataDir: dir });
    const copy = files.find((f) => f.endsWith(`/${IDENTITY_KEY_FILE}`));
    expect(copy).toBeDefined();
    expect(readFileSync(copy as string, "utf8")).toBe(readFileSync(identity.path, "utf8"));
    expect(statSync(copy as string).mode & 0o777).toBe(0o600);
  });
});

/** A stand-in Docker engine on a unix socket: enough for _ping and a list. */
async function fakeEngine(): Promise<{ socketPath: string; requests: string[]; close: () => Promise<void> }> {
  const socketPath = join(mkdtempSync(join(tmpdir(), "rp-dk-")), "docker.sock");
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url?.endsWith("/_ping")) {
      res.writeHead(200, { "content-type": "text/plain", "api-version": "1.51" });
      return res.end("OK");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { socketPath, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** GET through an agent environment's local endpoint (what dockerode and compose do). */
function viaEndpoint(socketPath: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

interface TlsRig {
  h: Harness;
  cookie: string;
  url: string;
  pin: string;
  /** Rampart's certificate, for raw clients to trust (as a CA: nothing skips verification). */
  certPem: string;
  engine: Awaited<ReturnType<typeof fakeEngine>>;
}

/** Rampart over real HTTPS with a self-signed certificate, and a fake engine for the agent. */
async function tlsRig(opts: Parameters<typeof createHarness>[0] = {}): Promise<TlsRig> {
  const h = createHarness(opts);
  const { certPem, keyPem } = createSelfSigned({ names: ["127.0.0.1"], now: new Date(), days: 30 });
  const pin = spkiPin(new X509Certificate(certPem));
  h.tlsState.pins = [pin];
  const srv = await h.listen({ tls: { key: keyPem, cert: certPem } });
  const engine = await fakeEngine();
  cleanups.push(() => srv.close(), () => engine.close(), () => h.agentsWiring.tunnels.stop());
  const cookie = await adminCookie(h);
  return { h, cookie, url: srv.https, pin, certPem, engine };
}

async function enrolled(rig: TlsRig, name = "edge") {
  const { environment, enrollment } = await createAgentEnv(rig.h, rig.cookie, { name, url: rig.url });
  const key = newKey();
  const result = await enrollAgent({
    url: enrollment.url,
    trust: enrollment.trust.mode === "pin" ? { pins: enrollment.trust.pins } : { system: true },
    token: enrollment.token,
    identityFingerprint: enrollment.identityFingerprint,
    key,
    facts: FACTS,
  });
  return { environment, enrollment, key, result };
}

async function connect(rig: TlsRig, envId: string, key: AgentKey, identityPublicKey: string, extra: { mode?: "full" | "read-only"; onPins?: (pins: string[]) => void } = {}) {
  const conn = await connectAgent({
    url: rig.url,
    trust: { pins: [rig.pin] },
    key,
    environmentId: envId,
    identityPublicKey,
    facts: { ...FACTS, mode: extra.mode ?? "full" },
    docker: { socketPath: rig.engine.socketPath },
    mode: extra.mode ?? "full",
    log: () => {},
    ...(extra.onPins ? { onPins: extra.onPins } : {}),
  });
  cleanups.push(() => conn.close());
  await expect.poll(() => rig.h.agentsWiring.tunnels.connected(envId) !== null).toBe(true);
  return conn;
}

async function closeCode(conn: AgentConnection): Promise<number> {
  return (await conn.closed).code;
}

describe("agent tunnels over TLS", () => {
  it("enrolls with the pinned certificate, connects, and serves Docker at the environment's endpoint", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    expect(result).toMatchObject({ environmentId: environment.id, environmentName: "edge", pins: [rig.pin] });

    await connect(rig, environment.id, key, result.identityPublicKey);
    const socket = rig.h.agentsWiring.tunnels.socketPath(environment.id);
    expect(await viaEndpoint(socket, "/v1.51/_ping")).toEqual({ status: 200, body: "OK" });
    expect(rig.engine.requests).toContain("GET /v1.51/_ping");

    const view = await (await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent`, { cookie: rig.cookie })).json();
    expect(view.agent).toMatchObject({ state: "enrolled", connected: true, mode: "full", version: "0.7.0", hostname: "edge-1", remoteAddress: "203.0.113.10" });
  });

  it("refuses a certificate the command didn't pin, before sending the token", async () => {
    const rig = await tlsRig();
    const { enrollment } = await createAgentEnv(rig.h, rig.cookie, { name: "edge", url: rig.url });
    const attempt = enrollAgent({
      url: enrollment.url,
      trust: { pins: ["sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="] },
      token: enrollment.token,
      identityFingerprint: enrollment.identityFingerprint,
      key: newKey(),
      facts: FACTS,
    });
    await expect(attempt).rejects.toMatchObject({ code: "pin_mismatch", seenPin: rig.pin });
    // Nothing reached Rampart: the token is still unused.
    expect(rig.h.db.select().from(schema.agentEnrollments).get()?.usedAt).toBeNull();
  });

  it("won't enroll with a Rampart whose identity isn't the one in the command", async () => {
    const rig = await tlsRig();
    const { enrollment } = await createAgentEnv(rig.h, rig.cookie, { name: "edge", url: rig.url });
    const attempt = enrollAgent({
      url: enrollment.url,
      trust: { pins: [rig.pin] },
      token: enrollment.token,
      identityFingerprint: fingerprint(newKey().publicKey),
      key: newKey(),
      facts: FACTS,
    });
    await expect(attempt).rejects.toMatchObject({ code: "identity" });
  });

  it("refuses an agent that can't sign with the enrolled key, and audits it once per source", async () => {
    const rig = await tlsRig();
    const { environment, result } = await enrolled(rig);
    const attempt = (key: AgentKey) =>
      connectAgent({
        url: rig.url,
        trust: { pins: [rig.pin] },
        key,
        environmentId: environment.id,
        identityPublicKey: result.identityPublicKey,
        facts: FACTS,
        docker: { socketPath: rig.engine.socketPath },
        mode: "full",
      });
    for (let i = 0; i < 3; i++) await expect(attempt(newKey())).rejects.toMatchObject({ code: "refused", closeCode: AGENT_CLOSE.unauthorized });
    const rows = rig.h.auditRows().filter((r) => r.action === "agents.auth_failed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ targetRef: environment.id, userId: null, metadata: { reason: "bad signature" } });
    expect(rig.h.agentsWiring.tunnels.connected(environment.id)).toBeNull();
  });

  it("revoking closes the tunnel at once, the endpoint answers 'agent offline', and the key stops working", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const conn = await connect(rig, environment.id, key, result.identityPublicKey);

    const wrongName = await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent/revoke`, { json: { confirmName: "nope" }, cookie: rig.cookie });
    expect(wrongName.status).toBe(400);
    const res = await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent/revoke`, { json: { confirmName: "edge" }, cookie: rig.cookie });
    expect(res.status).toBe(200);
    expect((await res.json()).agent).toMatchObject({ state: "revoked", connected: false });
    expect(await closeCode(conn)).toBe(AGENT_CLOSE.revoked);

    const offline = await viaEndpoint(rig.h.agentsWiring.tunnels.socketPath(environment.id), "/v1.51/_ping");
    expect(offline.status).toBe(503);
    expect(JSON.parse(offline.body)).toMatchObject({ tunnel: "offline" });

    await expect(connect(rig, environment.id, key, result.identityPublicKey)).rejects.toMatchObject({ closeCode: AGENT_CLOSE.revoked });
    expect(rig.h.auditRows().some((r) => r.action === "agents.revoked" && r.targetRef === environment.id)).toBe(true);
  });

  it("scans wait for the tunnel and start when it opens; revoking drops the ones that wait, and says so in the audit log", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const base = `/api/environments/${environment.id}`;
    const call = (path: string, json?: unknown) => rig.h.request(rig.h.app, `${base}${path}`, { cookie: rig.cookie, ...(json ? { json } : {}) });
    const engine = new FakeEngine();
    const ids = ["edge/one:1", "edge/two:1"].map((tag) => engine.resources.addImage({ tags: [tag], size: 1_000 })) as [string, string];
    rig.h.docker.set(rig.h.agentsWiring.tunnels.endpointFor(environment.id), onlineDocker({}, engine));
    const status = (id: string) => rig.h.db.select().from(schema.scans).where(eq(schema.scans.imageId, id)).all().map((r) => r.status);

    expect((await call(`/vulnerabilities/images/${ids[0]}/scan`, {})).status).toBe(202);
    expect((await (await call("/vulnerabilities/waiting")).json()).scans).toEqual([expect.objectContaining({ imageId: ids[0], waitingForAgent: true })]);
    const conn = await connect(rig, environment.id, key, result.identityPublicKey);
    await expect.poll(() => status(ids[0])).toEqual(["done"]);

    await conn.close();
    await expect.poll(() => rig.h.agentsWiring.tunnels.connected(environment.id)).toBeNull();
    expect((await call(`/vulnerabilities/images/${ids[1]}/scan`, {})).status).toBe(202);
    expect(status(ids[1])).toEqual(["queued"]);
    expect((await call("/agent/revoke", { confirmName: "edge" })).status).toBe(200);
    expect(status(ids[1])).toEqual([]);
    expect(rig.h.auditRows().find((r) => r.action === "agents.revoked")?.metadata).toMatchObject({ scansDropped: 1 });
    const refused = await call(`/vulnerabilities/images/${ids[1]}/scan`, {});
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.message).toMatch(/agent was revoked/);
  });

  it("re-enrolling with a new key closes the tunnel of the old one", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const conn = await connect(rig, environment.id, key, result.identityPublicKey);

    const next = (await (await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent/enrollment`, { json: { url: rig.url }, cookie: rig.cookie })).json()).enrollment as AgentEnrollmentView;
    // Still connected until the new key is registered.
    expect(rig.h.agentsWiring.tunnels.connected(environment.id)).not.toBeNull();
    const newAgentKey = newKey();
    await enrollAgent({ url: next.url, trust: { pins: [rig.pin] }, token: next.token, identityFingerprint: next.identityFingerprint, key: newAgentKey, facts: FACTS });
    expect(await closeCode(conn)).toBe(AGENT_CLOSE.revoked);
    await connect(rig, environment.id, newAgentKey, result.identityPublicKey);
  });

  it("a second connection with the same key replaces the first", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const first = await connect(rig, environment.id, key, result.identityPublicKey);
    const second = await connect(rig, environment.id, key, result.identityPublicKey);
    expect(await closeCode(first)).toBe(AGENT_CLOSE.replaced);
    expect(await viaEndpoint(rig.h.agentsWiring.tunnels.socketPath(environment.id), "/v1.51/_ping")).toEqual({ status: 200, body: "OK" });
    second.close();
  });

  it("refuses an agent on an unsupported protocol, and a handshake that isn't one", async () => {
    const rig = await tlsRig();
    const { environment, key } = await enrolled(rig);
    const raw = (send: (ws: WebSocket, hello: { nonce: string }) => void) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`${rig.url.replace("https:", "wss:")}/ws/agent`, { ca: rig.certPem });
        ws.once("message", (data) => send(ws, JSON.parse(String(data)) as { nonce: string }));
        ws.once("close", (code) => resolve(code));
        ws.once("error", reject);
      });

    const code = await raw((ws, hello) => {
      const nonce = Buffer.alloc(32, 1).toString("base64url");
      ws.send(
        JSON.stringify({
          type: "auth",
          protocol: TUNNEL_PROTOCOL + 7,
          environmentId: environment.id,
          nonce,
          agent: FACTS,
          signature: signWith(key.privateKeyPem, transcripts.agentAuth(environment.id, hello.nonce, nonce)),
        }),
      );
    });
    expect(code).toBe(AGENT_CLOSE.incompatible);
    const view = await (await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent`, { cookie: rig.cookie })).json();
    expect(view.agent.incompatible).toBe(true);

    expect(await raw((ws) => ws.send(Buffer.from([0, 1, 2])))).toBe(AGENT_CLOSE.badHandshake);
    expect(await raw((ws) => ws.send("{}"))).toBe(AGENT_CLOSE.badHandshake);
  });

  it("rate limits connection attempts per IP", async () => {
    const rig = await tlsRig({ agentConnectLimit: { max: 2, windowMs: 60_000 } });
    const statuses: (number | string)[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(
        await new Promise<number | string>((resolve) => {
          const ws = new WebSocket(`${rig.url.replace("https:", "wss:")}/ws/agent`, { ca: rig.certPem });
          ws.once("open", () => {
            ws.close();
            resolve("open");
          });
          ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
          ws.once("error", () => {});
        }),
      );
    }
    expect(statuses).toEqual(["open", "open", 429]);
  });

  it("an agent's mode is what it reports: shown, and enforced by the agent, not Rampart", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    await connect(rig, environment.id, key, result.identityPublicKey, { mode: "read-only" });
    const view = await (await rig.h.request(rig.h.app, `/api/environments/${environment.id}/agent`, { cookie: rig.cookie })).json();
    expect(view.agent.mode).toBe("read-only");
    // The agent's allowlist refuses writes (packages/tunnel), whatever Rampart sends
    // (the API also refuses them up front, but that is only for a clearer message).
    const refused = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ socketPath: rig.h.agentsWiring.tunnels.socketPath(environment.id), path: "/v1.51/containers/x/start", method: "POST" }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toMatchObject({ tunnel: "read_only", message: expect.stringMatching(/^This agent is read-only/) });
    expect(rig.engine.requests).not.toContain("POST /v1.51/containers/x/start");
  });

  it("sends connected agents the new TLS pin, signed, when the certificate changes", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const received: string[][] = [];
    await connect(rig, environment.id, key, result.identityPublicKey, { onPins: (pins) => void received.push(pins) });
    expect(received).toEqual([[rig.pin]]); // on connect

    const nextPin = spkiPin(new X509Certificate(createSelfSigned({ names: ["127.0.0.1"], now: new Date(), days: 30 }).certPem));
    rig.h.tlsState.pins = [nextPin];
    await rig.h.agents.pushPins();
    expect(received.at(-1)).toEqual([nextPin]);
  });

  it("deleting the environment closes its tunnel and removes its socket", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const conn = await connect(rig, environment.id, key, result.identityPublicKey);
    const res = await rig.h.request(rig.h.app, `/api/environments/${environment.id}`, { method: "DELETE", json: { confirmName: "edge" }, cookie: rig.cookie });
    expect(res.status).toBe(200);
    expect(await closeCode(conn)).toBe(AGENT_CLOSE.revoked);
    await expect.poll(() => {
      try {
        statSync(rig.h.agentsWiring.tunnels.socketPath(environment.id));
        return true;
      } catch {
        return false;
      }
    }).toBe(false);
  });

  it("an agent environment's endpoint can't be edited", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    const res = await h.request(h.app, `/api/environments/${environment.id}`, { method: "PATCH", json: { endpoint: "tcp://10.0.0.5:2375" }, cookie });
    expect(res.status).toBe(400);
  });
});

describe("rotating Rampart's identity", () => {
  it("revokes every agent, closes their tunnels, and agents refuse the new identity until they re-enroll", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const conn = await connect(rig, environment.id, key, result.identityPublicKey);
    const before = rig.h.agentsWiring.identity.current().fingerprint;

    const rotated = rotateIdentity({ db: rig.h.db, dataDir: join(rig.h.agentsWiring.identity.path, ".."), actor: "cli", osUser: "ops" });
    expect(rotated).toMatchObject({ previous: before, agentsRevoked: 1 });
    expect(rotated.current).not.toBe(before);
    // The running server picks the new key up from disk.
    expect(rig.h.agentsWiring.identity.current().fingerprint).toBe(rotated.current);
    expect(statSync(rig.h.agentsWiring.identity.path).mode & 0o777).toBe(0o600);

    // The re-check loop closes the open tunnel.
    rig.h.agentsWiring.tunnels.revalidate();
    expect(await closeCode(conn)).toBe(AGENT_CLOSE.revoked);
    await expect(connect(rig, environment.id, key, result.identityPublicKey)).rejects.toMatchObject({ closeCode: AGENT_CLOSE.revoked });

    // Even with its key un-revoked, an agent pinned to the old identity refuses the new one.
    rig.h.db.update(schema.agents).set({ revokedAt: null }).where(eq(schema.agents.environmentId, environment.id)).run();
    await expect(connect(rig, environment.id, key, result.identityPublicKey)).rejects.toBeInstanceOf(AgentConnectError);
    await expect(connect(rig, environment.id, key, result.identityPublicKey)).rejects.toMatchObject({ code: "identity" });

    expect(rig.h.auditRows().find((r) => r.action === "agents.identity_rotated")).toMatchObject({
      userId: null,
      metadata: { actor: "cli", osUser: "ops", previousFingerprint: before, fingerprint: rotated.current, agentsRevoked: 1 },
    });

    // A new enrollment carries the new identity and works.
    const again = await enrolled(rig, "edge-2");
    expect(again.enrollment.identityFingerprint).toBe(rotated.current);
    await connect(rig, again.environment.id, again.key, again.result.identityPublicKey);
  });

  it("voids unused enrollment tokens", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    rotateIdentity({ db: h.db, dataDir: join(h.agentsWiring.identity.path, ".."), actor: "cli" });
    expect((await enroll(h, enrollBody(enrollment.token, newKey()))).status).toBe(401);
  });
});

describe("auditing agent connections", () => {
  const connections = (h: Harness) => h.auditRows().filter((r) => r.action === "agents.connected");

  it("audits the first connection after enrollment, not routine reconnects", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const first = await connect(rig, environment.id, key, result.identityPublicKey);
    expect(connections(rig.h)).toHaveLength(1);
    expect(connections(rig.h)[0]).toMatchObject({
      userId: null,
      targetRef: environment.id,
      ip: "203.0.113.10",
      metadata: { reasons: ["first_connection"], address: "203.0.113.10", knownAddresses: ["203.0.113.10"], keyFingerprint: fingerprint(key.publicKey), agentMode: "full" },
    });

    first.close();
    await first.closed;
    for (let i = 0; i < 3; i++) (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    expect(connections(rig.h)).toHaveLength(1);
  });

  it("audits and notifies a connection from an address the agent hasn't used, once per address", async () => {
    const rig = await tlsRig();
    const facts: { type: string; address?: string; known?: string[] }[] = [];
    const forward = rig.h.agents.notify;
    rig.h.agents.notify = (fact) => {
      facts.push(fact as never);
      forward?.(fact);
    };
    const res = await rig.h.request(rig.h.app, "/api/notifications/channels", {
      json: { name: "sec", type: "webhook", events: ["agent.new_address"], secrets: { url: "https://hooks.example.com/rampart" } },
      cookie: rig.cookie,
    });
    expect(res.status).toBe(201);

    const { environment, key, result } = await enrolled(rig);
    (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    expect(facts).toEqual([]);

    rig.h.network.clientIp = "198.51.100.77";
    (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    expect(facts).toEqual([{ type: "agent.new_address", envId: environment.id, address: "198.51.100.77", known: ["203.0.113.10"], hostname: "edge-1", keyFingerprint: fingerprint(key.publicKey) }]);
    expect(connections(rig.h).map((r) => (r.metadata as { reasons: string[] }).reasons)).toEqual([["first_connection"], ["new_address"]]);
    expect(connections(rig.h)[1]).toMatchObject({ ip: "198.51.100.77", metadata: { address: "198.51.100.77", knownAddresses: ["203.0.113.10"] } });

    // Back on the first address: known, so routine.
    rig.h.network.clientIp = null;
    (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    expect(connections(rig.h)).toHaveLength(2);

    // Delivered as a high-severity event (passes a channel's quiet default).
    await rig.h.notifications.tick();
    const [payload] = JSON.parse(rig.h.outbound.requests[0]?.body ?? "{}").events ?? [];
    expect(payload).toMatchObject({ type: "agent.new_address", severity: "high", environment: { id: environment.id, name: "edge" } });
    expect(JSON.stringify(payload)).toContain("198.51.100.77");
  });

  it("flags a first connection from somewhere other than where the token was spent", async () => {
    const rig = await tlsRig();
    const { environment, key, result } = await enrolled(rig);
    const facts: unknown[] = [];
    rig.h.agents.notify = (fact) => void facts.push(fact);
    rig.h.network.clientIp = "198.51.100.5";
    (await connect(rig, environment.id, key, result.identityPublicKey)).close();
    expect(connections(rig.h)[0]?.metadata).toMatchObject({ reasons: ["first_connection", "new_address"], knownAddresses: ["203.0.113.10"] });
    expect(facts).toHaveLength(1);
  });

  it("groups IPv6 by /64, keeps the 16 most recent addresses, and starts over at re-enrollment", async () => {
    const h = createHarness();
    const cookie = await adminCookie(h);
    const { environment, enrollment } = await createAgentEnv(h, cookie);
    cleanups.push(() => h.agentsWiring.tunnels.stop());
    expect((await enroll(h, enrollBody(enrollment.token, newKey()))).status).toBe(201);
    const facts: { address: string }[] = [];
    h.agents.notify = (fact) => void facts.push(fact as never);
    const record = (ip: string) => h.agents.recordConnection(environment.id, FACTS, TUNNEL_PROTOCOL, ip);

    expect(record("2001:db8:1:2::10")).toEqual({ first: true, newAddress: true });
    // Same /64, another interface id (a privacy address): known.
    expect(record("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toEqual({ first: false, newAddress: false });
    expect(facts.map((f) => f.address)).toEqual(["2001:0db8:0001:0002::/64"]);

    for (let i = 1; i <= 16; i++) record(`198.51.100.${i}`);
    const seen = h.db.select().from(schema.agents).where(eq(schema.agents.environmentId, environment.id)).get()?.seenAddresses ?? [];
    expect(seen).toHaveLength(16);
    expect(seen[0]?.key).toBe("198.51.100.16");
    // The oldest fell off the list: it counts as new again.
    expect(seen.map((a) => a.key)).not.toContain("203.0.113.10");
    expect(record("203.0.113.10").newAddress).toBe(true);
    expect(record("198.51.100.16").newAddress).toBe(false);

    // A new key starts a new history.
    const { enrollment: next } = await (await h.request(h.app, `/api/environments/${environment.id}/agent/enrollment`, { json: { trust: "system" }, cookie })).json();
    expect((await enroll(h, enrollBody(next.token, newKey()), "192.0.2.50")).status).toBe(201);
    expect(record("192.0.2.50")).toEqual({ first: true, newAddress: false });
    expect(record("198.51.100.16")).toEqual({ first: false, newAddress: true });
  });
});

describe("agent sockets' path", () => {
  it("says, before anyone adds an agent, when the data directory is too long for them", async () => {
    const { agentsDirProblem, TunnelRegistry } = await import("./tunnels.ts");
    expect(agentsDirProblem("/data/agents")).toBeNull();
    const long = `/${"d".repeat(60)}/agents`;
    expect(agentsDirProblem(long)).toMatch(/^The data directory's path is too long for agent sockets \(110 > 100 characters\): set RAMPART_DATA_DIR to a path of at most 51 characters$/);
    // Adding one then answers with that reason instead of a bare 500.
    const registry = new TunnelRegistry({ dir: long, validate: () => null, onChange: () => {} });
    expect(() => registry.socketPath("0a23c995-4e13-4364-8913-cf7d3370dfde")).toThrow(expect.objectContaining({ status: 500, message: expect.stringMatching(/set RAMPART_DATA_DIR/) }));
  });
});
