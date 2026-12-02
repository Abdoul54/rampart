import { parseImageRef } from "@bulkhead/shared";
import { describe, expect, it } from "vitest";
import { redactOption } from "../containers/redact.ts";
import { PullProgress, pullErrorMessage } from "./schema.ts";

describe("parseImageRef", () => {
  it("defaults to :latest and splits registry, tag and digest", () => {
    expect(parseImageRef("alpine")).toEqual({ repository: "alpine", tag: "latest", display: "alpine:latest", implicitLatest: true });
    expect(parseImageRef("localhost:5000/team/app:1.2")).toMatchObject({ repository: "localhost:5000/team/app", tag: "1.2" });
    const digest = `sha256:${"c".repeat(64)}`;
    expect(parseImageRef(`ghcr.io/o/a:1@${digest}`)).toMatchObject({ repository: "ghcr.io/o/a", tag: digest, display: `ghcr.io/o/a@${digest}` });
  });

  it("rejects what isn't a reference", () => {
    for (const bad of ["", "UPPER/case", "a/../b", "a b", "a:", "-a", "a@sha256:123", "x".repeat(256)]) {
      expect(parseImageRef(bad), bad).toBeNull();
    }
  });
});

describe("PullProgress", () => {
  it("prints milestones, folds download ticks into a throttled summary, keeps the digest", () => {
    const lines: string[] = [];
    let now = 0;
    const p = new PullProgress((l) => lines.push(l), { now: () => now, everyMs: 2000 });
    p.event({ status: "Pulling from library/alpine", id: "3" });
    p.event({ status: "Pulling fs layer", id: "l1" });
    p.event({ status: "Waiting", id: "l1" });
    now = 2500;
    p.event({ status: "Downloading", id: "l1", progressDetail: { current: 1024, total: 4096 } });
    now = 2600;
    p.event({ status: "Downloading", id: "l1", progressDetail: { current: 2048, total: 4096 } });
    p.event({ status: "Pull complete", id: "l1" });
    p.event({ status: `Digest: sha256:${"d".repeat(64)}` });
    expect(lines).toEqual([
      "3: Pulling from library/alpine",
      "l1: Pulling fs layer",
      "Downloading 1 layer: 1.0 kB of 4.0 kB",
      "l1: Pull complete",
      `Digest: sha256:${"d".repeat(64)}`,
    ]);
    expect(p.digest).toBe(`sha256:${"d".repeat(64)}`);
    p.event({ error: "boom", errorDetail: { message: "boom" } });
    expect(p.error).toBe("boom");
  });

  it("adds a credentials hint to auth failures only", () => {
    expect(pullErrorMessage("unauthorized: authentication required")).toMatch(/credentials/);
    expect(pullErrorMessage("manifest unknown")).toBe("manifest unknown");
  });
});

describe("redactOption", () => {
  it("masks secret keys and secret pairs inside option strings", () => {
    expect(redactOption("password", "x")).toEqual({ key: "password", value: "••••••", redacted: true });
    expect(redactOption("o", "addr=1.2.3.4,username=u,password=p,vers=3")).toEqual({ key: "o", value: "addr=1.2.3.4,username=u,password=••••••,vers=3", redacted: true });
    expect(redactOption("device", "//srv/share")).toEqual({ key: "device", value: "//srv/share", redacted: false });
    expect(redactOption("device", "https://u:pw@host/x").value).not.toContain("pw@");
  });
});
