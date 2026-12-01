import { chmodSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUTH_SECRET_FILE, resolveAuthSecret } from "./secret.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "bulkhead-secret-"));
const mode = (path: string) => statSync(path).mode & 0o777;

describe("resolveAuthSecret()", () => {
  it("prefers BETTER_AUTH_SECRET and never touches the data dir", () => {
    const dir = join(tempDir(), "data");
    const secret = "x".repeat(40);
    expect(resolveAuthSecret({ envSecret: secret, dataDir: dir })).toEqual({ secret, source: "env" });
    expect(() => statSync(dir)).toThrow();
  });

  it("rejects a short env secret", () => {
    expect(() => resolveAuthSecret({ envSecret: "short", dataDir: tempDir() })).toThrow(/32/);
  });

  it("generates a secret on first run with mode 600, then reuses it", () => {
    const dir = join(tempDir(), "data");
    const first = resolveAuthSecret({ envSecret: undefined, dataDir: dir });
    expect(first.source).toBe("generated");
    expect(first.secret.length).toBeGreaterThanOrEqual(32);
    expect(mode(join(dir, AUTH_SECRET_FILE))).toBe(0o600);
    expect(mode(dir)).toBe(0o700);

    const second = resolveAuthSecret({ envSecret: undefined, dataDir: dir });
    expect(second).toMatchObject({ source: "file", secret: first.secret });
  });

  it("tightens permissions on an existing world-readable secret file", () => {
    const dir = tempDir();
    const path = join(dir, AUTH_SECRET_FILE);
    writeFileSync(path, "y".repeat(48));
    chmodSync(path, 0o644);
    const warnings: string[] = [];
    resolveAuthSecret({ envSecret: undefined, dataDir: dir, warn: (m) => warnings.push(m) });
    expect(mode(path)).toBe(0o600);
    expect(warnings).toHaveLength(1);
  });

  it("refuses a symlinked secret file", () => {
    const dir = tempDir();
    const target = join(dir, "elsewhere");
    writeFileSync(target, "z".repeat(48));
    symlinkSync(target, join(dir, AUTH_SECRET_FILE));
    expect(() => resolveAuthSecret({ envSecret: undefined, dataDir: dir })).toThrow(/symlink/);
  });
});
