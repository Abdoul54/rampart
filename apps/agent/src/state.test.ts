import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519 } from "@rampart/tunnel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentStore, type AgentState, generateKey, KEY_FILE, STATE_FILE, STATUS_FILE, StateError } from "./state.ts";
import { selfContainerId } from "./host.ts";

const PIN = `sha256/${"A".repeat(43)}=`;
let dir: string;

function stateFor(): AgentState {
  return {
    version: 1,
    url: "https://rampart.example:9443",
    environmentId: "env_1",
    environmentName: "edge",
    identityPublicKey: generateEd25519().publicKey,
    trust: { pins: [PIN] },
    enrolledAt: new Date(0).toISOString(),
    tokenId: "t".repeat(22),
  };
}

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "rampart-agent-")), "data");
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

describe("AgentStore", () => {
  it("keeps the key, the state and the status readable by the agent only", () => {
    const store = new AgentStore(dir);
    expect(store.key()).toBeNull();
    expect(store.state()).toBeNull();
    const key = generateKey();
    store.saveEnrollment(key, stateFor());
    store.saveStatus({ state: "connected", since: new Date(0).toISOString() });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const file of [KEY_FILE, STATE_FILE, STATUS_FILE]) expect(statSync(join(dir, file)).mode & 0o777, file).toBe(0o600);
    expect(store.key()).toEqual(key);
    expect(store.state()?.environmentName).toBe("edge");
    // The private key is only in agent-key.
    expect(readFileSync(join(dir, STATE_FILE), "utf8")).not.toContain("PRIVATE KEY");
    expect(readFileSync(join(dir, STATUS_FILE), "utf8")).not.toContain("PRIVATE KEY");
  });

  it("replaces pins, keeping the rest of the enrollment", () => {
    const store = new AgentStore(dir);
    store.saveEnrollment(generateKey(), stateFor());
    const next = `sha256/${"B".repeat(43)}=`;
    store.savePins([next]);
    expect(store.state()?.trust).toEqual({ pins: [next] });
    expect(store.state()?.environmentId).toBe("env_1");
  });

  it("refuses a state file it doesn't understand instead of guessing", () => {
    const store = new AgentStore(dir);
    store.saveEnrollment(generateKey(), stateFor());
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ ...stateFor(), trust: { pins: [] } }));
    expect(() => store.state()).toThrow(StateError);
    writeFileSync(join(dir, STATE_FILE), "{");
    expect(() => store.state()).toThrow(StateError);
  });

  it("can't repin before enrolling", () => {
    expect(() => new AgentStore(dir).savePins([PIN])).toThrow(StateError);
  });
});

describe("selfContainerId", () => {
  it("finds the container id Docker writes into the mount table", () => {
    const id = "a".repeat(64);
    const mountinfo = `612 590 0:31 /var/lib/docker/containers/${id}/hostname /etc/hostname rw,relatime - ext4 /dev/sda1 rw\n`;
    expect(selfContainerId(mountinfo)).toBe(id);
    expect(selfContainerId("612 590 0:31 / / rw - overlay overlay rw\n")).toBeNull();
  });
});
