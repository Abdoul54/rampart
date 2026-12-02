import { describe, expect, it } from "vitest";
import { MASK } from "../containers/redact.ts";
import { envFileEntries, envScrubber, envSecretValues } from "./env-scrub.ts";

describe("envFileEntries", () => {
  it("reads values like compose: export, quotes and trailing comments", () => {
    const text = [
      "# comment",
      "export A_TOKEN=abc123",
      'B_SECRET="quoted value"',
      "C_KEY='single # not a comment'",
      "D_PASSWORD=plain # trailing comment",
      "  E = spaced  ",
      "not a line",
    ].join("\n");
    expect(envFileEntries(text)).toEqual([
      { name: "A_TOKEN", value: "abc123" },
      { name: "B_SECRET", value: "quoted value" },
      { name: "C_KEY", value: "single # not a comment" },
      { name: "D_PASSWORD", value: "plain" },
      { name: "E", value: "spaced" },
    ]);
  });
});

describe("envSecretValues", () => {
  it("takes secret-named values and values with inline secrets, skips short and trivial ones", () => {
    const text = "API_TOKEN=tok-1234\nAUTH_ENABLED=true\nDB_PASSWORD=abc\nURL=https://u:pw-999@h/x\nPORT=8080\nNAME=shop\n";
    expect(envSecretValues(text)).toEqual(["https://u:pw-999@h/x", "tok-1234"]);
    expect(envSecretValues(null)).toEqual([]);
  });
});

describe("envScrubber", () => {
  it("masks every occurrence, longest first, then inline secrets", () => {
    const scrub = envScrubber("A_TOKEN=abcd\nB_TOKEN=abcdef-long\n");
    expect(scrub("x abcdef-long y abcd z abcd")).toBe(`x ${MASK} y ${MASK} z ${MASK}`);
    expect(scrub("--password=hunter22 seen")).toBe(`--password=${MASK} seen`);
    expect(envScrubber(null)("nothing here")).toBe("nothing here");
  });
});
