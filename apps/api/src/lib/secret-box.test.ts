import { describe, expect, it } from "vitest";
import { SecretBox, SecretBoxError } from "./secret-box.ts";

const KEY = "a-secret-key-that-is-at-least-32-characters";

describe("secret box", () => {
  it("round-trips, and never stores the plaintext", () => {
    const box = new SecretBox(KEY);
    const sealed = box.seal("https://hooks.slack.com/services/T0/B0/xyz", "notification-channel:1:webhookUrl");
    expect(sealed).toMatch(/^v1\.[\w-]+$/);
    expect(sealed).not.toContain("hooks.slack.com");
    expect(box.open(sealed, "notification-channel:1:webhookUrl")).toBe("https://hooks.slack.com/services/T0/B0/xyz");
    // A fresh IV each time.
    expect(box.seal("same", "a")).not.toBe(box.seal("same", "a"));
  });

  it("a value moved to another channel or field, a wrong key, or a tampered value doesn't open", () => {
    const box = new SecretBox(KEY);
    const sealed = box.seal("token", "notification-channel:1:token");
    expect(() => box.open(sealed, "notification-channel:2:token")).toThrow(SecretBoxError);
    expect(() => box.open(sealed, "notification-channel:1:url")).toThrow(SecretBoxError);
    expect(() => new SecretBox(`${KEY}-other`).open(sealed, "notification-channel:1:token")).toThrow(/secret key replaced/);
    const raw = Buffer.from(sealed.slice(3), "base64url");
    raw[14] = (raw[14] ?? 0) ^ 1;
    expect(() => box.open(`v1.${raw.toString("base64url")}`, "notification-channel:1:token")).toThrow(SecretBoxError);
    expect(() => box.open("v2.abc", "x")).toThrow(/Unknown/);
    expect(() => new SecretBox("short")).toThrow(/32/);
  });
});
