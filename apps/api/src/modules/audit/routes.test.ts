import { appendAuditRow, type Db } from "@bulkhead/db";
import { describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test/harness.ts";

const base = { targetType: null, targetRef: null, envId: null, ip: "198.51.100.9" } as const;

/** Rows with a spread of actors, actions, targets, environments and outcomes. */
function seed(h: Harness, adminId: string) {
  const db: Db = h.db;
  const at = (iso: string) => new Date(iso);
  const env = h.environments.create({ name: "alpha", endpoint: "unix:///x.sock" });
  appendAuditRow(db, { ...base, action: "containers.stop", userId: adminId, targetType: "container", targetRef: "c-old", envId: env.id, metadata: { status: 200, name: "shop-web-1", image: "shop:1" } }, at("2026-11-28T10:00:00Z"));
  appendAuditRow(db, { ...base, action: "containers.start", userId: adminId, targetType: "container", targetRef: "c-new", envId: env.id, metadata: { status: 200, name: "shop-web-1", image: "shop:2" } }, at("2026-11-29T10:00:00Z"));
  appendAuditRow(db, { ...base, action: "containers.remove", userId: adminId, targetType: "container", targetRef: "c-other", envId: env.id, metadata: { status: 403, name: "db-1" } }, at("2026-11-29T11:00:00Z"));
  appendAuditRow(db, { ...base, action: "auth.login", userId: null, metadata: { status: 401, email: "x@example.com", suppressedSinceLastRow: 37 } }, at("2026-11-30T09:00:00Z"));
  appendAuditRow(db, { ...base, action: "user.reset_password", userId: null, metadata: { actor: "cli", osUser: "ops", outcome: "success" } }, at("2026-11-30T12:00:00Z"));
  appendAuditRow(db, { ...base, action: "=HYPERLINK(\"http://evil\")", userId: null, metadata: { status: 500 } }, at("2026-12-01T08:00:00Z"));
  return { env };
}

async function setup(opts: { auditExportCap?: number } = {}) {
  const h = createHarness(opts);
  const admin = await h.createUser("admin@example.com", [{ role: "admin" }]);
  await h.createUser("op@example.com", [{ role: "operator" }]);
  await h.createUser("viewer@example.com", [{ role: "viewer" }]);
  const cookie = {
    admin: (await h.login("admin@example.com")).cookie,
    op: (await h.login("op@example.com")).cookie,
    viewer: (await h.login("viewer@example.com")).cookie,
  };
  const { env } = seed(h, admin.id);
  const list = async (query = "", who: keyof typeof cookie = "admin") => {
    const res = await h.request(h.app, `/api/audit${query}`, { cookie: cookie[who] });
    return { res, body: (await res.json()) as { entries: any[]; nextCursor: number | null } };
  };
  return { h, admin, cookie, env, list };
}

describe("audit API access", () => {
  it("is admin-only (audit:read): 403 for operators and viewers, 401 signed out", async () => {
    const { h, cookie } = await setup();
    const routes = [
      ["GET", "/api/audit"],
      ["GET", "/api/audit/actors"],
      ["GET", "/api/audit/export?format=csv"],
      ["GET", "/api/audit/some-id"],
      ["POST", "/api/audit/verify"],
    ] as const;
    for (const [method, path] of routes) {
      for (const who of ["op", "viewer"] as const) {
        const res = await h.request(h.app, path, { method, cookie: cookie[who], ...(method === "POST" ? { json: {} } : {}) });
        expect(res.status, `${who} ${method} ${path}`).toBe(403);
      }
      expect((await h.request(h.app, path, { method, ...(method === "POST" ? { json: {} } : {}) })).status).toBe(401);
    }
  });
});

describe("GET /api/audit", () => {
  it("lists newest first with actors, environments, outcomes and dropped counts", async () => {
    const { list, env } = await setup();
    const { entries } = (await list()).body;
    const ours = entries.filter((e) => e.action !== "auth.login" || e.actor.kind === "anonymous");
    expect(ours.slice(0, 6).map((e) => e.action)).toEqual([
      '=HYPERLINK("http://evil")',
      "user.reset_password",
      "auth.login",
      "containers.remove",
      "containers.start",
      "containers.stop",
    ]);
    const byAction = Object.fromEntries(entries.map((e) => [e.action, e]));
    expect(byAction["containers.stop"]).toMatchObject({ actor: { kind: "user", email: "admin@example.com" }, envName: "alpha", envId: env.id, outcome: "success" });
    expect(byAction["containers.remove"].outcome).toBe("denied");
    const anonymousLogin = entries.find((e) => e.action === "auth.login" && e.actor.kind === "anonymous");
    expect(anonymousLogin).toMatchObject({ outcome: "denied", dropped: 37 });
    expect(byAction["user.reset_password"]).toMatchObject({ actor: { kind: "cli", osUser: "ops" }, outcome: "success" });
    expect(byAction['=HYPERLINK("http://evil")'].outcome).toBe("error");
  });

  it("paginates with a cursor, without duplicates or gaps", async () => {
    const { h, list } = await setup();
    for (let i = 0; i < 120; i++) appendAuditRow(h.db, { ...base, action: `bulk.${i}`, userId: null, metadata: { status: 200 } });
    const seen: number[] = [];
    let cursor: number | null = null;
    let pages = 0;
    do {
      const { body } = await list(`?action=bulk.${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...body.entries.map((e) => e.seq));
      cursor = body.nextCursor;
      pages++;
      expect(body.entries.length).toBeLessThanOrEqual(50);
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);
  });

  it("filters by actor, action prefix, target, environment, outcome and date", async () => {
    const { list, admin, env } = await setup();
    const actions = async (q: string) => (await list(q)).body.entries.map((e) => e.action);

    expect(await actions(`?actor=${admin.id}&action=containers.`)).toEqual(["containers.remove", "containers.start", "containers.stop"]);
    expect(await actions("?actor=cli")).toEqual(["user.reset_password"]);
    expect(await actions("?actor=anonymous&action=auth.")).toEqual(["auth.login"]);
    expect(await actions("?action=containers.st")).toEqual(["containers.start", "containers.stop"]);
    expect(await actions("?action=CONTAINERS.")).toEqual([]); // case-sensitive prefix
    expect(await actions("?target=c-other")).toEqual(["containers.remove"]);
    expect(await actions(`?env=${env.id}&outcome=denied`)).toEqual(["containers.remove"]);
    expect(await actions("?outcome=error")).toEqual(['=HYPERLINK("http://evil")']);
    expect(await actions(`?from=${encodeURIComponent("2026-11-29T00:00:00Z")}&to=${encodeURIComponent("2026-11-29T23:59:59Z")}`)).toEqual([
      "containers.remove",
      "containers.start",
    ]);
    expect((await list("?outcome=maybe")).res.status).toBe(400);
  });

  it("matches a container by id OR name, so history survives recreates", async () => {
    const { list } = await setup();
    const rows = (await list("?targetType=container&target=c-new&targetName=shop-web-1")).body.entries;
    expect(rows.map((e) => [e.action, e.targetRef])).toEqual([
      ["containers.start", "c-new"],
      ["containers.stop", "c-old"],
    ]);
  });
});

describe("GET /api/audit/:id and /actors", () => {
  it("returns one entry with metadata and hashes", async () => {
    const { h, list, cookie } = await setup();
    const [first] = (await list("?action=containers.stop")).body.entries;
    const res = await h.request(h.app, `/api/audit/${first.id}`, { cookie: cookie.admin });
    const { entry } = await res.json();
    expect(entry).toMatchObject({ id: first.id, metadata: { name: "shop-web-1" }, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await h.request(h.app, "/api/audit/nope", { cookie: cookie.admin })).status).toBe(404);
  });

  it("lists actors present in the log", async () => {
    const { h, cookie, admin } = await setup();
    const { actors } = await (await h.request(h.app, "/api/audit/actors", { cookie: cookie.admin })).json();
    const kinds = actors.map((a: { actor: { kind: string; id?: string } }) => a.actor.kind === "user" ? a.actor.id : a.actor.kind);
    expect(kinds).toEqual(expect.arrayContaining([admin.id, "cli", "anonymous"]));
  });
});

describe("GET /api/audit/export", () => {
  it("streams CSV with the filters applied, neutralises formulas, and is audited", async () => {
    const { h, cookie } = await setup();
    const res = await h.request(h.app, "/api/audit/export?format=csv&action=containers.", { cookie: cookie.admin });
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="bulkhead-audit-.*\.csv"/);
    const lines = (await res.text()).trim().split("\n");
    expect(lines[0]).toContain('"seq","created_at","actor"');
    expect(lines).toHaveLength(4); // header + 3 container rows
    expect(lines.slice(1).every((l) => l.includes('"containers.'))).toBe(true);

    const all = await (await h.request(h.app, "/api/audit/export?format=csv", { cookie: cookie.admin })).text();
    expect(all).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(all).not.toMatch(/(^|,)"=HYPERLINK/m);

    const row = h.auditRows().filter((r) => r.action === "audit.export").at(0);
    expect(row).toMatchObject({ outcome: "success", metadata: { format: "csv", filters: { action: "containers." }, rows: 3, capped: false } });
  });

  it("streams valid JSON and stops at the cap", async () => {
    const { h, cookie } = await setup({ auditExportCap: 4 });
    const res = await h.request(h.app, "/api/audit/export?format=json", { cookie: cookie.admin });
    expect(res.headers.get("x-bulkhead-export-capped")).toBe("true");
    const rows = JSON.parse(await res.text());
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ action: expect.any(String), hash: expect.any(String) });
  });
});

describe("POST /api/audit/verify", () => {
  it("reports OK with the head, records itself, and catches tampering", async () => {
    const { h, cookie } = await setup();
    const ok = await (await h.request(h.app, "/api/audit/verify", { json: {}, cookie: cookie.admin })).json();
    expect(ok.result).toMatchObject({ ok: true, head: { seq: expect.any(Number), hash: expect.any(String) } });
    expect(h.auditRows().at(-1)).toMatchObject({ action: "audit.verify", metadata: { ok: true } });

    const target = h.auditRows().find((r) => r.action === "containers.remove");
    h.db.$client.exec("DROP TRIGGER audit_log_no_update");
    h.db.$client.prepare("UPDATE audit_log SET metadata = '{\"status\":200}' WHERE id = ?").run(target?.id);
    const broken = await (await h.request(h.app, "/api/audit/verify", { json: {}, cookie: cookie.admin })).json();
    expect(broken.result).toMatchObject({ ok: false, brokenAt: { id: target?.id, reason: "hash_mismatch" } });
  });
});
