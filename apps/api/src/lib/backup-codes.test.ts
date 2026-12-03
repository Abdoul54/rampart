import { describe, expect, it } from "vitest";
import { backupCodeHasher } from "./backup-codes.ts";

describe("backup code hashing", () => {
  const { hashBackupCode, backupCodeStore } = backupCodeHasher("a-test-secret-that-is-long-enough-0123456789");

  it("stores hashes only, keyed by the secret; re-encoding a remaining list is idempotent", async () => {
    const stored = JSON.parse(await backupCodeStore.encrypt(JSON.stringify(["abcde-12345", "fghij-67890"]))) as string[];
    expect(stored).toEqual([hashBackupCode("abcde-12345"), hashBackupCode("fghij-67890")]);
    expect(JSON.stringify(stored)).not.toContain("abcde");
    // After a code is used, the plugin re-encodes what's left: hashes pass through unchanged.
    expect(JSON.parse(await backupCodeStore.encrypt(JSON.stringify(stored.slice(1))))).toEqual(stored.slice(1));
    expect(await backupCodeStore.decrypt(JSON.stringify(stored))).toBe(JSON.stringify(stored));
    expect(backupCodeHasher("another-secret-that-is-long-enough-0123456").hashBackupCode("abcde-12345")).not.toBe(stored[0]);
    expect(hashBackupCode(" abcde-12345 ")).toBe(stored[0]);
  });
});
