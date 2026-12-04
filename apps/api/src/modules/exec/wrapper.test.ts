import { execQuerySchema } from "@rampart/shared";
import { describe, expect, it } from "vitest";
import { CLEANUP_SCRIPT, cleanupCommand, PidMarkerParser, SHELL_WRAPPER, shellCommand } from "./wrapper.ts";

describe("shell command (no user input in the wrapper)", () => {
  it("only accepts allowlisted shells", () => {
    for (const shell of ["sh; rm -rf /", "bash -c 'id'", "$(id)", "/bin/zsh", "sh\n", "SH"]) {
      expect(execQuerySchema.safeParse({ shell }).success, shell).toBe(false);
    }
    expect(execQuerySchema.parse({ shell: "bash" }).shell).toBe("bash");
  });

  it("only accepts plain user names or ids", () => {
    for (const user of ["root;id", "$(id)", "`id`", "a b", "../../etc", "-u0", "root:$(id)", "x".repeat(40)]) {
      expect(execQuerySchema.safeParse({ user }).success, user).toBe(false);
    }
    for (const user of ["root", "1000", "1000:1000", "app:app", "www-data"]) {
      expect(execQuerySchema.safeParse({ user }).success, user).toBe(true);
    }
  });

  it("passes the shell as a separate argument to a constant script", () => {
    expect(shellCommand("sh")).toEqual(["/bin/sh", "-c", SHELL_WRAPPER, "/bin/sh"]);
    expect(shellCommand("bash")).toEqual(["/bin/sh", "-c", SHELL_WRAPPER, "bash"]);
    // A value that slipped past validation still can't become a command.
    expect(() => shellCommand("sh; id" as never)).toThrow();
  });

  it("builds the cleanup from a constant script and validated arguments", () => {
    const marker = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";
    expect(cleanupCommand(42, marker)).toEqual(["/bin/sh", "-c", CLEANUP_SCRIPT, "rampart-cleanup", "42", marker]);
    expect(cleanupCommand(null, marker)[4]).toBe("");
    expect(() => cleanupCommand(42, "x; reboot")).toThrow();
  });
});

describe("PID marker parsing", () => {
  const feed = (...chunks: string[]) => {
    const p = new PidMarkerParser();
    const out = chunks.map((c) => p.push(Buffer.from(c)).toString()).join("");
    return { pid: p.pid, out };
  };

  it("takes the PID from the first line and strips it", () => {
    expect(feed("RAMPART_PID=42\r\n/ # ")).toEqual({ pid: 42, out: "/ # " });
  });

  it("handles the marker split across chunks", () => {
    expect(feed("RAMPART_", "PID=1", "37\r", "\nprompt")).toEqual({ pid: 137, out: "prompt" });
  });

  it("accepts digits only", () => {
    for (const first of ["RAMPART_PID=12abc", "RAMPART_PID=-5", "RAMPART_PID=", "RAMPART_PID= 7", "RAMPART_PID=1"]) {
      expect(feed(`${first}\nrest`).pid, first).toBeNull();
    }
    expect(feed("RAMPART_PID=12345678901\n").pid).toBeNull(); // more than 10 digits
  });

  it("ignores later RAMPART_PID lines (they're just output)", () => {
    const r = feed("RAMPART_PID=42\n", "echo\nRAMPART_PID=999\n");
    expect(r.pid).toBe(42);
    expect(r.out).toBe("echo\nRAMPART_PID=999\n");
  });

  it("passes a non-marker first line through untouched", () => {
    expect(feed("hello\nworld")).toEqual({ pid: null, out: "hello\nworld" });
    expect(feed("x".repeat(70))).toEqual({ pid: null, out: "x".repeat(70) });
  });
});
