import { describe, expect, it } from "vitest";
import { count, noun, sentence } from "./words";

describe("noun and count", () => {
  it("one of a thing isn't many", () => {
    expect(count(1, "service")).toBe("1 service");
    expect(count(0, "service")).toBe("0 services");
    expect(count(2, "policy", "policies")).toBe("2 policies");
    expect(noun(1, "image")).toBe("image");
  });
});

describe("sentence", () => {
  it("ends with one full stop, whoever wrote the text", () => {
    expect(sentence("Trivy isn't installed.")).toBe("Trivy isn't installed.");
    expect(sentence("Trivy isn't installed")).toBe("Trivy isn't installed.");
    expect(sentence("Is it there? ")).toBe("Is it there?");
  });
});
