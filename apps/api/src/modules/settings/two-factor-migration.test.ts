import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, IN_MEMORY, migrationsFolder, runMigrations, seedRoles } from "@rampart/db";
import { describe, expect, it } from "vitest";
import { SettingsService } from "./service.ts";

/** A database as 0.7 left it: every migration before 0016. */
function database07() {
  const dir = mkdtempSync(join(tmpdir(), "rampart-migrations-"));
  cpSync(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
  journal.entries = journal.entries.slice(0, 16);
  writeFileSync(journalPath, JSON.stringify(journal));
  const db = createDb(IN_MEMORY);
  runMigrations(db, dir);
  rmSync(dir, { recursive: true, force: true });
  seedRoles(db);
  const sqlite = db.$client;
  return {
    db,
    sqlite,
    user(id: string, opts: { role?: string; envId?: string; invited?: boolean; twoFactor?: boolean } = {}) {
      sqlite.prepare("insert into users (id,name,email,created_at,updated_at,two_factor_enabled) values (?,?,?,0,0,?)").run(id, id, `${id}@example.com`, opts.twoFactor ? 1 : 0);
      if (!opts.invited) {
        sqlite.prepare("insert into accounts (id,account_id,provider_id,user_id,password,created_at,updated_at) values (?,?,'credential',?,'hash',0,0)").run(`acc-${id}`, id, id);
      }
      if (opts.role) sqlite.prepare("insert into user_roles (id,user_id,role_id,environment_id,created_at) values (?,?,?,?,0)").run(`role-${id}`, id, opts.role, opts.envId ?? null);
    },
    setting(value: string, by: string | null = null) {
      sqlite.prepare("insert into app_settings (key,value,updated_at,updated_by) values ('security.require_2fa_admins',?,5,?)").run(value, by);
    },
    upgrade() {
      runMigrations(db);
      return new SettingsService({ db }).get("security.require_2fa");
    },
    notices: () => sqlite.prepare("select user_id, notice, dismissed_at is not null as dismissed from user_notices order by user_id, notice").all() as { user_id: string; notice: string; dismissed: number }[],
  };
}

describe("migration 0016 (requiring 2FA becomes optional)", () => {
  it("a new install doesn't require 2FA", () => {
    const old = database07();
    expect(old.upgrade()).toBe("off");
    expect(old.sqlite.prepare("select * from app_settings").all()).toEqual([]);
    expect(old.notices()).toEqual([]);
  });

  it("an install that never touched the setting keeps requiring it: the old default was never stored", () => {
    const old = database07();
    old.user("ada", { role: "admin" });
    expect(old.sqlite.prepare("select * from app_settings").all()).toEqual([]);
    expect(old.upgrade()).toBe("admins");
  });

  it("an explicit choice is kept, with who made it and when", () => {
    const on = database07();
    on.user("ada", { role: "admin" });
    on.setting("true", "ada");
    expect(on.upgrade()).toBe("admins");

    const off = database07();
    off.user("ada", { role: "admin" });
    off.setting("false", "ada");
    expect(off.upgrade()).toBe("off");
    expect(off.sqlite.prepare("select key, value, updated_at, updated_by from app_settings").all()).toEqual([
      { key: "security.require_2fa", value: '"off"', updated_at: 5, updated_by: "ada" },
    ]);
  });

  it("tells the global admins who can sign in, once, and only where it was required", () => {
    const old = database07();
    old.sqlite.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e1','local','unix:///a',0,0)").run();
    old.user("ada", { role: "admin" });
    old.user("scoped", { role: "admin", envId: "e1" });
    old.user("invited", { role: "admin", invited: true });
    old.user("olive", { role: "operator" });
    old.upgrade();
    expect(old.notices().filter((n) => n.notice === "2fa_optional")).toEqual([{ user_id: "ada", notice: "2fa_optional", dismissed: 0 }]);

    const off = database07();
    off.user("ada", { role: "admin" });
    off.setting("false");
    off.upgrade();
    expect(off.notices().filter((n) => n.notice === "2fa_optional")).toEqual([]);
  });

  it("the new checklist step stays off existing users' checklists; the account note only skips those with 2FA on", () => {
    const old = database07();
    old.user("ada", { role: "admin", twoFactor: true });
    old.user("olive", { role: "operator" });
    old.upgrade();
    expect(old.notices().filter((n) => n.notice !== "2fa_optional")).toEqual([
      { user_id: "ada", notice: "2fa_account", dismissed: 1 },
      { user_id: "ada", notice: "2fa_step", dismissed: 1 },
      { user_id: "olive", notice: "2fa_step", dismissed: 1 },
    ]);
  });
});
