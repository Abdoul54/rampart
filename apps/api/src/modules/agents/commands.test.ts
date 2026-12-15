import { readFileSync } from "node:fs";
import { AGENT_ENV_FILE, agentCommands, agentImage, agentRepinCommand, enrollmentEnvFile } from "@rampart/shared";
import { describe, expect, it } from "vitest";

/** What the Add → Agent dialog shows is what README documents and scripts/dogfood.sh runs. */
const read = (path: string) => readFileSync(new URL(`../../../../../${path}`, import.meta.url), "utf8");
const { version } = JSON.parse(read("apps/api/package.json")) as { version: string };
const minor = version.split(".").slice(0, 2).join(".");

describe("agent commands", () => {
  it("run the agent image on Rampart's minor tag", () => {
    expect(agentImage("0.7.3")).toBe("lo119/rampart-agent:0.7");
    expect(agentImage(version)).toBe(`lo119/rampart-agent:${minor}`);
  });

  it("are README's, byte for byte", () => {
    const readme = read("README.md");
    const full = agentCommands(version, "full");
    const readOnly = agentCommands(version, "read-only");
    expect(readme).toContain(full.enroll.split("\n")[0]);
    expect(readme).toContain(`rm ${AGENT_ENV_FILE}`);
    expect(readme).toContain(readOnly.run);
    expect(full.run).toBe(readOnly.run.replace(" -e RAMPART_AGENT_MODE=read-only", ""));
    for (const line of full.compose.split("\n")) expect(readme).toContain(line);
  });

  it("switch compose.agent.yml to read-only by its one mode line", () => {
    const compose = read("compose.agent.yml");
    expect(compose.match(/RAMPART_AGENT_MODE: full/g)).toHaveLength(1);
    expect(agentCommands(version, "read-only").compose).toContain("sed -i 's/RAMPART_AGENT_MODE: full/RAMPART_AGENT_MODE: read-only/' compose.agent.yml");
    expect(agentCommands(version, "full").compose).not.toContain("sed");
  });

  it("put the token in an env file the agent reads, never in a command", () => {
    const enrollment = {
      token: "rpa_abc.def",
      expiresAt: "2026-12-15T23:00:00.000Z",
      url: "https://rampart.example.com:9443",
      identityFingerprint: "SHA256:id",
      trust: { mode: "pin" as const, pins: ["sha256/a=", "sha256/b="] },
    };
    const file = enrollmentEnvFile(enrollment);
    expect(file.split("\n").filter((l) => !l.startsWith("#"))).toEqual([
      "RAMPART_URL=https://rampart.example.com:9443",
      "RAMPART_PIN=sha256/a=,sha256/b=",
      "RAMPART_IDENTITY=SHA256:id",
      "RAMPART_ENROLL_TOKEN=rpa_abc.def",
      "",
    ]);
    expect(enrollmentEnvFile({ ...enrollment, trust: { mode: "system" } })).toContain("\nRAMPART_CA=system\n");
    const all = Object.values(agentCommands(version, "full")).join("\n");
    expect(all).not.toMatch(/rpa_|RAMPART_ENROLL_TOKEN/);
  });

  it("repin as README gives it", () => {
    const readme = read("README.md");
    expect(readme).toContain(agentRepinCommand());
    expect(agentRepinCommand("sha256/x=")).toBe("docker exec -u 1000:1000 rampart-agent node /app/agent.mjs repin sha256/x=");
  });
});
