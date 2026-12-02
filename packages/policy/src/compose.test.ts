import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { hasReference, interpolate, normalizeCompose, parseShortPort, parseShortVolume } from "./compose.ts";

describe("interpolate", () => {
  const vars = { A: "1", EMPTY: "" };
  it.each([
    ["$A ${A}", "1 1"],
    ["${MISSING}", ""],
    ["${MISSING:-def}", "def"],
    ["${EMPTY:-def}", "def"],
    ["${EMPTY-def}", ""],
    ["${A:+alt}", "alt"],
    ["${EMPTY:+alt}", ""],
    ["${EMPTY+alt}", "alt"],
    ["${MISSING:-${A}}", "1"],
    ["${A:?required}", "1"],
    ["$$A costs $$5", "$A costs $5"],
    ["price: $5", "price: $5"],
    ["${unterminated", "${unterminated"],
  ])("%s", (input, expected) => {
    expect(interpolate(input, vars)).toBe(expected);
  });

  it("tells references from escaped dollars", () => {
    expect(hasReference("${A}")).toBe(true);
    expect(hasReference("pre$A")).toBe(true);
    expect(hasReference("$$A")).toBe(false);
    expect(hasReference("costs $5")).toBe(false);
  });
});

describe("short syntax", () => {
  it.each([
    ["5432", { target: "5432", published: null, hostIp: null }],
    ["8080:80", { target: "80", published: "8080", hostIp: null }],
    ["127.0.0.1:5432:5432/tcp", { target: "5432", published: "5432", hostIp: "127.0.0.1" }],
    ["127.0.0.1::80", { target: "80", published: null, hostIp: "127.0.0.1" }],
    ["[::1]:6379:6379", { target: "6379", published: "6379", hostIp: "::1" }],
    ["8000-8010:8000-8010", { target: "8000-8010", published: "8000-8010", hostIp: null }],
  ])("port %s", (spec, expected) => {
    expect(parseShortPort(spec)).toEqual(expected);
  });

  it.each([
    ["/data", { type: "volume", source: null, target: "/data", readOnly: false }],
    ["db:/var/lib/db", { type: "volume", source: "db", target: "/var/lib/db", readOnly: false }],
    ["./conf:/etc/app:ro,z", { type: "bind", source: "./conf", target: "/etc/app", readOnly: true }],
    ["/etc:/host:ro", { type: "bind", source: "/etc", target: "/host", readOnly: true }],
    ["~/x:/x", { type: "bind", source: "~/x", target: "/x", readOnly: false }],
  ])("volume %s", (spec, expected) => {
    expect(parseShortVolume(spec)).toEqual(expected);
  });
});

describe("normalizeCompose", () => {
  it("reads both syntaxes, interpolates from .env, and keeps env sources from the raw file", () => {
    const raw = parse(`
services:
  db:
    image: "postgres:\${PG_TAG}"
    user: 999
    privileged: "\${PRIV:-false}"
    cap_add: [cap_sys_nice]
    ports:
      - target: 5432
        published: "\${PORT}"
        host_ip: 127.0.0.1
    volumes:
      - type: bind
        source: /srv/db
        target: /var/lib/postgresql/data
        read_only: true
      - tmpfs:/tmp
    environment:
      - POSTGRES_PASSWORD=\${PG_PASSWORD}
      - POSTGRES_USER=app
      - EMPTY=
      - PASSTHROUGH
    env_file:
      - path: ./.env
        required: false
    labels:
      - team=data
    healthcheck:
      test: NONE
  broken: "not a service"
`);
    const project = normalizeCompose(raw, { project: "shop", env: { PG_TAG: "17.2", PORT: "15432" }, envFiles: { ".env": ["PG_PASSWORD", "POSTGRES_USER"] } });
    expect(project.services).toHaveLength(1);
    expect(project.services[0]).toEqual({
      name: "db",
      image: "postgres:17.2",
      privileged: false,
      user: "999",
      networkMode: null,
      pid: null,
      ipc: null,
      capAdd: ["SYS_NICE"],
      securityOpt: [],
      memoryLimit: false,
      cpuLimit: false,
      healthcheck: "disabled",
      readOnly: false,
      volumes: [
        { type: "bind", source: "/srv/db", target: "/var/lib/postgresql/data", readOnly: true },
        { type: "volume", source: "tmpfs", target: "/tmp", readOnly: false },
      ],
      ports: [{ target: "5432", published: "15432", hostIp: "127.0.0.1" }],
      environment: [
        { name: "PG_PASSWORD", source: "env_file", empty: false },
        { name: "POSTGRES_USER", source: "literal", empty: false },
        { name: "POSTGRES_PASSWORD", source: "interpolated", empty: false },
        { name: "EMPTY", source: "literal", empty: true },
        { name: "PASSTHROUGH", source: "interpolated", empty: true },
      ],
      labels: { team: "data" },
    });
  });

  it("tolerates documents without services", () => {
    expect(normalizeCompose(null, { project: "x" })).toEqual({ name: "x", services: [] });
    expect(normalizeCompose({ services: [] }, { project: "x" }).services).toEqual([]);
  });
});
