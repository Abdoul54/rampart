import { describe, expect, it } from "vitest";
import { MASK, redactArgs, redactEnvEntry, redactInline, redactInspect, redactLabel } from "./redact.ts";

describe("redactEnvEntry()", () => {
  it.each([
    "DB_PASSWORD=hunter2",
    "POSTGRES_PASSWD=hunter2",
    "JWT_SECRET=hunter2",
    "GITHUB_TOKEN=hunter2",
    "STRIPE_API_KEY=hunter2",
    "AWS_SECRET_ACCESS_KEY=hunter2",
    "GOOGLE_CREDENTIALS=hunter2",
    "PRIVATE_PEM=hunter2",
    "BASIC_AUTH=hunter2",
    "SENTRY_DSN=hunter2",
    "PASSWORD_SALT=hunter2",
    "db_password=hunter2",
  ])("masks %s", (entry) => {
    const out = redactEnvEntry(entry);
    expect(out).toEqual({ name: entry.split("=")[0], value: MASK, redacted: true });
  });

  it("keeps ordinary variables, including PWD", () => {
    expect(redactEnvEntry("NODE_ENV=production")).toEqual({ name: "NODE_ENV", value: "production", redacted: false });
    expect(redactEnvEntry("PWD=/app")).toEqual({ name: "PWD", value: "/app", redacted: false });
    expect(redactEnvEntry("EMPTY_TOKEN=")).toEqual({ name: "EMPTY_TOKEN", value: "", redacted: false });
  });

  it("masks only the password inside a DATABASE_URL", () => {
    expect(redactEnvEntry("DATABASE_URL=postgres://app:s3cr3t-pw@db:5432/app?sslmode=require")).toEqual({
      name: "DATABASE_URL",
      value: `postgres://app:${MASK}@db:5432/app?sslmode=require`,
      redacted: true,
    });
    expect(redactEnvEntry("REDIS_URL=redis://:onlypass@cache:6379/0").value).toBe(`redis://:${MASK}@cache:6379/0`);
    // No password: untouched.
    expect(redactEnvEntry("UPSTREAM=http://user@host:80/").redacted).toBe(false);
  });

  it("masks Password=/Pwd= in semicolon connection strings", () => {
    expect(
      redactEnvEntry("MSSQL=Server=db,1433;Database=app;User Id=sa;Password=Sup3r;Encrypt=true;").value,
    ).toBe(`Server=db,1433;Database=app;User Id=sa;Password=${MASK};Encrypt=true;`);
    expect(redactEnvEntry("ODBC=Driver={X};Uid=app;PWD=abc 123;").value).toBe(`Driver={X};Uid=app;PWD=${MASK};`);
    expect(redactEnvEntry("CONN=password = spaced ; host=db").value).toBe(`password = ${MASK}; host=db`);
  });
});

describe("redactArgs()", () => {
  it("masks --flag=value and --flag value for secret-looking flags", () => {
    expect(redactArgs(["server", "--password=hunter2", "--api-token", "tok123", "--port", "8080"]).map((a) => a.value)).toEqual([
      "server",
      `--password=${MASK}`,
      "--api-token",
      MASK,
      "--port",
      "8080",
    ]);
  });

  it("masks secrets inside shell strings (healthchecks, sh -c)", () => {
    const [kind, shell] = redactArgs(["CMD-SHELL", "curl -fsS -u admin:pa55 http://u:p4ss@localhost/health --auth-key=xyz || exit 1"]);
    expect(kind?.value).toBe("CMD-SHELL");
    expect(shell?.value).toBe(`curl -fsS -u admin:${MASK} http://u:${MASK}@localhost/health --auth-key=${MASK} || exit 1`);
    expect(shell?.redacted).toBe(true);
  });

  it("masks JVM-style -Dsome.password=value", () => {
    expect(redactInline("-Djavax.net.ssl.trustStorePassword=changeit -Xmx1g").value).toBe(
      `-Djavax.net.ssl.trustStorePassword=${MASK} -Xmx1g`,
    );
  });
});

describe("redactLabel()", () => {
  it("masks secret-looking label keys and inline secrets", () => {
    expect(redactLabel("traefik.http.middlewares.a.basicauth.users", "admin:$apr1$x").value).toBe(MASK);
    expect(redactLabel("com.docker.compose.project", "shop")).toEqual({ key: "com.docker.compose.project", value: "shop", redacted: false });
    expect(redactLabel("backup.target", "s3://key:secretval@bucket/x").value).toBe(`s3://key:${MASK}@bucket/x`);
  });
});

describe("redactInspect()", () => {
  const raw = {
    Id: "abc",
    Args: ["--db-password", "argsecret"],
    Config: {
      Env: ["DATABASE_URL=postgres://app:urlsecret@db/app", "API_TOKEN=envsecret", "TZ=UTC", "NOEQUALS"],
      Cmd: ["--password=cmdsecret"],
      Entrypoint: ["/entry.sh", "--secret", "entrysecret"],
      Healthcheck: { Test: ["CMD", "check", "--token=hcsecret"], Interval: 30_000_000_000 },
      Labels: { "app.auth.password": "labelsecret", "app.tier": "web" },
    },
    HostConfig: {
      LogConfig: { Type: "splunk", Config: { "splunk-token": "logsecret", "splunk-url": "https://u:logurlsecret@splunk" } },
      Privileged: false,
      Memory: 0,
    },
    NetworkSettings: { SandboxKey: "/var/run/docker/netns/abc" },
  };

  it("masks every secret anywhere in the document", () => {
    const out = redactInspect(raw);
    const text = JSON.stringify(out);
    for (const secret of ["urlsecret", "envsecret", "cmdsecret", "entrysecret", "hcsecret", "labelsecret", "logsecret", "logurlsecret", "argsecret"]) {
      expect(text, secret).not.toContain(secret);
    }
    const config = out.Config as Record<string, any>;
    expect(config.Env).toEqual([`DATABASE_URL=postgres://app:${MASK}@db/app`, `API_TOKEN=${MASK}`, "TZ=UTC", "NOEQUALS"]);
    expect(config.Entrypoint).toEqual(["/entry.sh", "--secret", MASK]);
    expect(config.Healthcheck.Test).toEqual(["CMD", "check", `--token=${MASK}`]);
    expect(config.Healthcheck.Interval).toBe(30_000_000_000);
    expect(config.Labels["app.tier"]).toBe("web");
    // Non-secret structure is preserved.
    expect((out.HostConfig as Record<string, unknown>).Privileged).toBe(false);
    expect(out.Id).toBe("abc");
  });

  it("does not mutate its input", () => {
    redactInspect(raw);
    expect(raw.Config.Env[1]).toBe("API_TOKEN=envsecret");
  });
});
