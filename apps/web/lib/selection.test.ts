import { describe, expect, it } from "vitest";
import { retain, toggle, toggleRange } from "./selection";

const ORDER = ["a", "b", "c", "d", "e"];
const picked = (s: ReadonlySet<string>) => [...s].sort().join("");

describe("toggle", () => {
  it("adds an item, and takes it out again", () => {
    const one = toggle(new Set(), "b");
    expect(picked(one)).toBe("b");
    expect(picked(toggle(one, "b"))).toBe("");
  });

  it("leaves the set it was given alone", () => {
    const before = new Set(["a"]);
    toggle(before, "b");
    expect(picked(before)).toBe("a");
  });
});

describe("toggleRange", () => {
  it("selects everything between the last row touched and this one, both included", () => {
    expect(picked(toggleRange(new Set(["b"]), ORDER, "b", "d"))).toBe("bcd");
  });

  it("works upwards too", () => {
    expect(picked(toggleRange(new Set(["d"]), ORDER, "d", "a"))).toBe("abcd");
  });

  it("keeps what is selected outside the range", () => {
    expect(picked(toggleRange(new Set(["a", "c"]), ORDER, "c", "d"))).toBe("acd");
  });

  it("clears the range when the row clicked was selected", () => {
    expect(picked(toggleRange(new Set(["a", "b", "c", "d"]), ORDER, "b", "d"))).toBe("a");
  });

  it("is a plain toggle when there is no row to start from, or it isn't listed any more", () => {
    expect(picked(toggleRange(new Set(), ORDER, null, "c"))).toBe("c");
    expect(picked(toggleRange(new Set(), ORDER, "gone", "c"))).toBe("c");
  });
});

describe("retain", () => {
  it("drops what the list no longer shows", () => {
    expect(picked(retain(new Set(["a", "c", "e"]), ["a", "b", "c"]))).toBe("ac");
  });

  it("gives back the same set when nothing is dropped, so nothing renders again", () => {
    const before = new Set(["a", "c"]);
    expect(retain(before, ORDER)).toBe(before);
  });
});
