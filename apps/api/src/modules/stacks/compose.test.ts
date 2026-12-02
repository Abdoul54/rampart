import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CliComposeRunner, composeArgs, composeEnv, OutputLines } from "./compose.ts";

/** A stand-in `docker` binary: prints its argv and environment, then exits per the last arg. */
function fakeDocker(): string {
  const dir = mkdtempSync(join(tmpdir(), "bh-fake-docker-"));
  const bin = join(dir, "docker");
  writeFileSync(
    bin,
    `#!/bin/sh
for a in "$@"; do last="$a"; done
if [ "$1" = compose ] && [ "$2" = version ]; then echo "2.40.0"; exit 0; fi
if [ "$last" = hang ]; then exec sleep 30; fi
printf 'ARG=%s\\n' "$@"
env | sort | sed 's/^/ENV /'
printf 'err line\\r\\nprogress 1\\rprogress 2\\n' >&2
[ "$last" = fail ] && exit 3
exit 0
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("compose invocation", () => {
  it("passes only what the docker CLI needs (no API secrets for compose to interpolate)", () => {
    const env = composeEnv("unix:///var/run/docker.sock", {
      PATH: "/usr/bin",
      HOME: "/data",
      BETTER_AUTH_SECRET: "s3cret",
      DATABASE_PATH: "/data/bulkhead.db",
      NODE_OPTIONS: "--inspect",
    });
    expect(env).toEqual({ DOCKER_HOST: "unix:///var/run/docker.sock", PATH: "/usr/bin", HOME: "/data" });
  });

  it("builds a fixed argv around the stack's folder and name", () => {
    expect(composeArgs({ project: "shop", dir: "/data/stacks/1", args: ["up", "--detach"] })).toEqual([
      "compose", "--ansi", "never", "--progress", "plain",
      "--project-name", "shop", "--project-directory", "/data/stacks/1", "--file", "/data/stacks/1/compose.yml",
      "up", "--detach",
    ]);
  });

  it("splits output on \\n, \\r\\n and \\r, and caps long lines", () => {
    const out: string[] = [];
    const lines = new OutputLines((l) => out.push(l));
    lines.push("a\r\nb\rc");
    lines.push("d\ne");
    lines.push("x".repeat(2500));
    lines.end();
    expect(out.slice(0, 4)).toEqual(["a", "b", "cd", "e" + "x".repeat(1999)]);
    expect(out.every((l) => l.length <= 2000)).toBe(true);
  });
});

describe("CliComposeRunner (real spawn, fake docker binary)", () => {
  it("runs without a shell, with the minimal env, and merges stdout/stderr lines", async () => {
    const runner = new CliComposeRunner(fakeDocker());
    const dir = mkdtempSync(join(tmpdir(), "bh-stack-"));
    const lines: string[] = [];
    process.env.BULKHEAD_TEST_SECRET = "must-not-leak";
    try {
      const result = await runner.run({
        endpoint: "tcp://proxy:2375",
        project: "shop",
        dir,
        args: ["up", "--detach", "$(touch /tmp/pwned)"],
        onLine: (l) => lines.push(l),
      });
      expect(result).toEqual({ exitCode: 0 });
    } finally {
      delete process.env.BULKHEAD_TEST_SECRET;
    }
    // The odd argument arrives verbatim: nothing interpreted it.
    expect(lines).toContain("ARG=$(touch /tmp/pwned)");
    expect(lines).toContain("ARG=shop");
    expect(lines).toContain("ENV DOCKER_HOST=tcp://proxy:2375");
    expect(lines.filter((l) => l.startsWith("ENV ")).map((l) => l.split("=")[0])).not.toContain("ENV BULKHEAD_TEST_SECRET");
    expect(lines.join("\n")).not.toContain("must-not-leak");
    expect(lines).toEqual(expect.arrayContaining(["err line", "progress 1", "progress 2"]));
  });

  it("reports a failing exit code, a missing binary, and the installed version", async () => {
    const runner = new CliComposeRunner(fakeDocker());
    const dir = mkdtempSync(join(tmpdir(), "bh-stack-"));
    expect(await runner.run({ endpoint: "", project: "p", dir, args: ["fail"] })).toEqual({ exitCode: 3 });
    expect(await runner.version()).toBe("2.40.0");

    const missing = new CliComposeRunner(join(dir, "no-such-docker"));
    const r = await missing.run({ endpoint: "", project: "p", dir, args: ["up"] });
    expect(r.error).toContain("isn't installed");
    expect(await missing.version()).toBeNull();
  });

  it("stops the process on abort and on timeout", async () => {
    const runner = new CliComposeRunner(fakeDocker());
    const dir = mkdtempSync(join(tmpdir(), "bh-stack-"));
    const controller = new AbortController();
    const pending = runner.run({ endpoint: "", project: "p", dir, args: ["hang"], signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const aborted = await pending;
    expect(aborted.error).toContain("shutting down");

    const timedOut = await runner.run({ endpoint: "", project: "p", dir, args: ["hang"], timeoutMs: 100 });
    expect(timedOut.error).toBe("Timed out");
  });
});
