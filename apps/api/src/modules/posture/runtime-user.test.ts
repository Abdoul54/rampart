import { describe, expect, it } from "vitest";
import type { DockerClient } from "../environments/docker.ts";
import { MainProcessUsers, type RuntimeInspect, SETTLE_MS } from "./runtime-user.ts";

const STARTED = "2026-12-01T12:00:00Z";
const T0 = Date.parse(STARTED);

function fakeClient(opts: { top?: () => unknown; securityOptions?: string[]; infoFails?: boolean } = {}) {
  const calls = { top: [] as unknown[], info: 0 };
  const client = {
    info: async () => {
      calls.info++;
      if (opts.infoFails) throw new Error("down");
      return { SecurityOptions: opts.securityOptions ?? ["name=seccomp,profile=builtin", "name=cgroupns"] };
    },
    getContainer: () => ({
      top: async (o: unknown) => {
        calls.top.push(o);
        return (opts.top ?? (() => ({ Titles: ["PID", "USER"], Processes: [["77", "nobody"], ["4242", "1000"]] })))();
      },
    }),
  } as unknown as DockerClient;
  return { client, calls };
}

const running = (patch: Partial<RuntimeInspect> = {}): RuntimeInspect => ({ Id: "c1", State: { Running: true, Pid: 4242, StartedAt: STARTED }, ...patch });

describe("MainProcessUsers", () => {
  it("reads PID 1's user with `ps -o pid,user` and caches it per container start", async () => {
    const users = new MainProcessUsers({ now: () => T0 + SETTLE_MS });
    const { client, calls } = fakeClient();
    expect(await users.observe("e", client, running())).toEqual({ mainProcessUser: "1000" });
    expect(await users.observe("e", client, running())).toEqual({ mainProcessUser: "1000" });
    expect(calls.top).toEqual([{ ps_args: "-o pid,user" }]);
    // A restart is a new answer.
    await users.observe("e", client, running({ State: { Running: true, Pid: 4242, StartedAt: "2026-12-01T12:00:05Z" } }));
    expect(calls.top).toHaveLength(2);
  });

  it("doesn't trust a root answer before the container settles (an entrypoint may not have dropped yet)", async () => {
    let now = T0 + 1_000;
    const users = new MainProcessUsers({ now: () => now });
    const { client, calls } = fakeClient({ top: () => ({ Titles: ["PID", "USER"], Processes: [["4242", "root"]] }) });
    expect(await users.observe("e", client, running())).toEqual({});
    now = T0 + SETTLE_MS;
    expect(await users.observe("e", client, running())).toEqual({ mainProcessUser: "root" });
    expect(await users.observe("e", client, running())).toEqual({ mainProcessUser: "root" });
    expect(calls.top).toHaveLength(2);
  });

  it("trusts a non-root answer at once, but caches only settled answers", async () => {
    const users = new MainProcessUsers({ now: () => T0 + 500 });
    const { client, calls } = fakeClient();
    expect(await users.observe("e", client, running())).toEqual({ mainProcessUser: "1000" });
    await users.observe("e", client, running());
    expect(calls.top).toHaveLength(2);
  });

  it("is unknown for stopped containers, failed or odd top output, and an unlisted PID", async () => {
    const users = new MainProcessUsers({ now: () => T0 + SETTLE_MS });
    expect(await users.observe("e", fakeClient().client, running({ State: { Running: false, Pid: 0, StartedAt: STARTED } }))).toEqual({});
    const failing = fakeClient({ top: () => Promise.reject(new Error("409")) });
    expect(await users.observe("e", failing.client, running())).toEqual({});
    expect(await users.observe("e", fakeClient({ top: () => ({ Titles: ["Name", "PID"], Processes: [["x", "4242"]] }) }).client, running({ Id: "c2" }))).toEqual({});
    expect(await users.observe("e", fakeClient({ top: () => ({ Titles: ["PID", "USER"], Processes: [["1", "root"]] }) }).client, running({ Id: "c3" }))).toEqual({});
  });

  it("is unknown under user-namespace remapping (host uids aren't container uids), unless the container opts out", async () => {
    const users = new MainProcessUsers({ now: () => T0 + SETTLE_MS });
    const remapped = fakeClient({ securityOptions: ["name=seccomp,profile=builtin", "name=userns"] });
    expect(await users.observe("e", remapped.client, running())).toEqual({});
    expect(remapped.calls.top).toHaveLength(0);
    expect(await users.observe("e", remapped.client, running({ HostConfig: { UsernsMode: "host" } }))).toEqual({ mainProcessUser: "1000" });
    expect(remapped.calls.info).toBe(1); // cached per environment
    // Daemon info unavailable: don't guess.
    expect(await users.observe("other", fakeClient({ infoFails: true }).client, running())).toEqual({});
  });
});
