import { describe, expect, it } from "vitest";
import { checkComposeFile } from "./compose-file.ts";

const check = (yaml: string, name = "shop") => checkComposeFile(yaml, name);
const messages = (yaml: string) => check(yaml).issues.map((i) => i.message);

describe("compose file checks", () => {
  it("accepts a plain image-based file and lists its services", () => {
    const r = check(`services:
  web:
    image: nginx:1.27
    env_file: .env
    volumes: ["./html:/usr/share/nginx/html:ro"]
  db:
    image: postgres:17
    env_file: [./.env]
secrets:
  token:
    environment: API_TOKEN
`);
    expect(r.issues).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.services).toEqual(["web", "db"]);
    expect(r.images).toEqual({ web: "nginx:1.27", db: "postgres:17" });
  });

  it("refuses every file compose would read from Rampart's own container", () => {
    const yaml = `include:
  - other.yml
services:
  a:
    image: x
    env_file: /data/rampart.db
  b:
    image: x
    env_file:
      - .env
      - path: ../../.auth-secret
  c:
    image: x
    env_file: \${SECRET_PATH}
  d:
    image: x
    extends:
      file: /etc/compose.yml
      service: base
  e:
    image: x
    label_file: ./labels
secrets:
  key:
    file: /data/.auth-secret
configs:
  conf:
    file: ./conf
`;
    const r = check(yaml);
    const text = r.issues.map((i) => i.message).join("\n");
    expect(text).toContain("`include` isn't supported");
    expect(text).toContain("services.a.env_file");
    expect(text).toContain("services.b.env_file[1].path");
    expect(text).not.toContain("services.b.env_file[0]");
    expect(text).toContain("services.c.env_file"); // interpolated paths too
    expect(text).toContain("services.d.extends.file");
    expect(text).toContain("services.e.label_file");
    expect(text).toContain("secrets.key: `file:`");
    expect(text).toContain("configs.conf: `file:`");
    expect(r.issues).toHaveLength(8);
    // Each issue points at its line.
    expect(r.issues.find((i) => i.message.includes("services.a.env_file"))?.line).toBe(6);
  });

  it("refuses build, plugin providers and API socket injection", () => {
    const text = messages(`services:
  app:
    build: .
  model:
    provider:
      type: model
  ci:
    image: docker:cli
    use_api_socket: true
`).join("\n");
    expect(text).toContain("services.app.build: building images isn't supported");
    expect(text).toContain("services.model.provider");
    expect(text).toContain("services.ci.use_api_socket");
    expect(text).toContain("services.model needs an `image:`");
  });

  it("refuses a top-level name that isn't the stack's", () => {
    expect(messages("name: other\nservices:\n  a:\n    image: x\n")[0]).toContain("Remove the top-level `name:`");
    expect(messages("name: shop\nservices:\n  a:\n    image: x\n")).toEqual([]);
  });

  it("reports YAML errors with their line, and rejects non-mappings and empty services", () => {
    const bad = check("services:\n  a:\n    image: x\n  a:\n    image: y\n");
    expect(bad.issues[0]).toMatchObject({ line: 4 });
    expect(messages("- just\n- a list\n")[0]).toContain("must be a mapping");
    expect(messages("services: {}\n")[0]).toContain("at least one service");
    expect(messages("version: '3'\n")[0]).toContain("at least one service");
  });

  it("stops alias bombs", () => {
    const lines = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
    for (let i = 1; i < 12; i++) lines.push(`${"b".repeat(i)}: &${"b".repeat(i)} [${Array(10).fill(i === 1 ? "*a" : `*${"b".repeat(i - 1)}`).join(", ")}]`);
    lines.push("services:\n  s:\n    image: x");
    const r = check(lines.join("\n"));
    expect(r.issues[0]?.message).toMatch(/alias/i);
  });

  describe("relative bind sources", () => {
    const yaml = `services:
  web:
    image: nginx:1.27
    volumes:
      - ./html:/usr/share/nginx/html:ro
      - ../shared:/shared
      - ~/cache:/cache
      - .:/app
      - data:/data
      - /srv/web:/srv
      - type: bind
        source: ./conf
        target: /etc/nginx/conf.d
      - type: bind
        source: /etc/ssl
        target: /ssl
      - type: volume
        source: ./not-a-bind
        target: /x
volumes:
  data: {}
`;

    it("warns on a local stack, naming each one and its line", () => {
      const r = check(yaml);
      expect(r.issues).toEqual([]);
      expect(r.warnings.map((w) => [w.message.split(":")[0], w.line])).toEqual([
        ["services.web.volumes[0]", 5],
        ["services.web.volumes[1]", 6],
        ["services.web.volumes[2]", 7],
        ["services.web.volumes[3]", 8],
        ["services.web.volumes[6].source", 12],
      ]);
      expect(r.warnings[0]?.message).toContain("named volume or an absolute path");
    });

    it("refuses them on an agent's host", () => {
      const r = checkComposeFile(yaml, "shop", { agent: true });
      expect(r.warnings).toEqual([]);
      expect(r.issues).toHaveLength(5);
      expect(r.issues[0]?.message).toContain("can't be used on an agent's host");
      expect(r.issues[0]?.message).toContain("use a named volume or an absolute path");
    });

    it("leaves named volumes and absolute paths alone", () => {
      const r = checkComposeFile(
        `services:
  web:
    image: nginx:1.27
    volumes: ["data:/data", "/srv:/srv:ro", "\${DATA_DIR}:/x"]
volumes:
  data: {}
`,
        "shop",
        { agent: true },
      );
      expect(r.issues).toEqual([]);
      expect(r.warnings).toEqual([]);
    });
  });
});
