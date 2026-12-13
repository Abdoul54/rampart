import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { AgentConnectError, type EnrollOptions, generateEd25519, spkiPin } from "@rampart/tunnel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The same self-signed certificates Rampart makes for itself.
import { createSelfSigned } from "../../api/src/lib/x509.ts";
import { EXIT_CONFIG, EXIT_USAGE, runCli, VERSION } from "./cli.ts";
import { AgentStore } from "./state.ts";

const IDENTITY = `SHA256:${"b".repeat(43)}`;
const token = (id: string) => `rpa_${id.repeat(22)}.${"s".repeat(43)}`;
let dir: string;

function io(env: Record<string, string | undefined>, extra: Partial<Parameters<typeof runCli>[1]> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env: { RAMPART_AGENT_DATA: dir, ...env }, facts: async () => ({ version: VERSION, mode: "full" as const, hostname: "edge-1" }), ...extra },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rampart-agent-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("enroll", () => {
  const identity = generateEd25519();
  const PIN = `sha256/${"A".repeat(43)}=`;
  const env = (id: string) => ({ RAMPART_ENROLL_TOKEN: token(id), RAMPART_URL: "https://rampart.example:9443", RAMPART_PIN: PIN, RAMPART_IDENTITY: IDENTITY });

  it("enrolls once per token, with a fresh key, and saves the pins Rampart signed", async () => {
    const enroll = vi.fn(async (_opts: EnrollOptions) => ({ environmentId: "env_1", environmentName: "edge", identityPublicKey: identity.publicKey, pins: [PIN, `sha256/${"N".repeat(43)}=`] }));
    const first = io(env("a"), { enroll });
    expect(await runCli(["enroll"], first.io)).toBe(0);
    const store = new AgentStore(dir);
    const key = store.key();
    expect(enroll.mock.calls[0]?.[0]).toMatchObject({ url: "https://rampart.example:9443", identityFingerprint: IDENTITY, trust: { pins: [PIN] } });
    expect(enroll.mock.calls[0]?.[0].key.publicKey).toBe(key?.publicKey);
    expect(store.state()).toMatchObject({ environmentId: "env_1", tokenId: "a".repeat(22), trust: { pins: [PIN, `sha256/${"N".repeat(43)}=`] } });
    // Nothing printed carries the token's secret.
    expect([...first.out, ...first.err].join("\n")).not.toContain("s".repeat(43));

    // The same token again: nothing to do (the agent restarted with it still set).
    expect(await runCli(["enroll"], io(env("a"), { enroll }).io)).toBe(0);
    expect(enroll).toHaveBeenCalledTimes(1);

    // A new token: a new key.
    expect(await runCli(["enroll"], io(env("b"), { enroll }).io)).toBe(0);
    expect(enroll).toHaveBeenCalledTimes(2);
    expect(store.key()?.publicKey).not.toBe(key?.publicKey);
  });

  it("keeps the previous enrollment when a new one fails", async () => {
    const ok = vi.fn(async () => ({ environmentId: "env_1", environmentName: "edge", identityPublicKey: identity.publicKey, pins: null }));
    await runCli(["enroll"], io(env("a"), { enroll: ok }).io);
    const store = new AgentStore(dir);
    const before = { key: store.key(), state: store.state() };
    const failing = io(env("b"), {
      enroll: async () => {
        throw new AgentConnectError("enrollment", "Rampart refused the enrollment: That enrollment token isn't valid");
      },
    });
    expect(await runCli(["enroll"], failing.io)).toBe(1);
    expect(failing.err.join("\n")).toContain("isn't valid");
    expect({ key: store.key(), state: store.state() }).toEqual(before);
  });

  it("exits 78 on a setting restarting won't fix", async () => {
    expect(await runCli(["enroll"], io({}).io)).toBe(EXIT_CONFIG);
    expect(await runCli(["run"], io({ RAMPART_AGENT_MODE: "sudo" }).io)).toBe(EXIT_CONFIG);
    // Not enrolled and no token.
    const run = io({});
    expect(await runCli(["run"], run.io)).toBe(EXIT_CONFIG);
    expect(run.err.join("\n")).toContain("not enrolled");
  });
});

describe("commands", () => {
  it("version, help and usage errors", async () => {
    const v = io({});
    expect(await runCli(["version"], v.io)).toBe(0);
    expect(v.out).toEqual([VERSION]);
    expect(await runCli(["nope"], io({}).io)).toBe(EXIT_USAGE);
    expect(await runCli(["run", "extra"], io({}).io)).toBe(EXIT_USAGE);
  });

  it("health is 0 only while connected, and ignores enrollment settings", async () => {
    const store = new AgentStore(dir);
    expect(await runCli(["health"], io({}).io)).toBe(1);
    store.saveStatus({ state: "waiting", since: new Date().toISOString(), message: "revoked", retryAt: new Date().toISOString() });
    expect(await runCli(["health"], io({}).io)).toBe(1);
    store.saveStatus({ state: "connected", since: new Date().toISOString() });
    expect(await runCli(["health"], io({ RAMPART_ENROLL_TOKEN: "garbage" }).io)).toBe(0);
  });
});

describe("repin", () => {
  let server: tls.Server;
  let url: string;
  let pin: string;

  beforeEach(async () => {
    const cert = createSelfSigned({ names: ["127.0.0.1"], now: new Date(), days: 1 });
    pin = spkiPin(cert.certPem);
    server = tls.createServer({ cert: cert.certPem, key: cert.keyPem }, (s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  function enrolled(pins: string[]) {
    const store = new AgentStore(dir);
    store.saveEnrollment(generateEd25519(), {
      version: 1,
      url,
      environmentId: "env_1",
      environmentName: "edge",
      identityPublicKey: generateEd25519().publicKey,
      trust: { pins },
      enrolledAt: new Date().toISOString(),
      tokenId: "t".repeat(22),
    });
    return store;
  }

  it("shows the key Rampart presents when it isn't pinned", async () => {
    enrolled([`sha256/${"A".repeat(43)}=`]);
    const show = io({});
    expect(await runCli(["repin"], show.io)).toBe(1);
    expect(show.out.join("\n")).toContain(`rampart-agent repin ${pin}`);
  });

  it("pins a key only if Rampart presents it", async () => {
    const store = enrolled([`sha256/${"A".repeat(43)}=`]);
    const wrong = io({});
    expect(await runCli(["repin", `sha256/${"Q".repeat(43)}=`], wrong.io)).toBe(1);
    expect(store.state()?.trust).toEqual({ pins: [`sha256/${"A".repeat(43)}=`] });
    expect(await runCli(["repin", "not-a-pin"], io({}).io)).toBe(EXIT_USAGE);

    expect(await runCli(["repin", pin], io({}).io)).toBe(0);
    expect(store.state()?.trust).toEqual({ pins: [pin] });
    const again = io({});
    expect(await runCli(["repin"], again.io)).toBe(0);
    expect(again.out.join("\n")).toContain("already pins");
  });
});
