import { type Db, schema } from "@rampart/db";
import { SETTINGS, type SettingKey, type Settings } from "@rampart/shared";

/**
 * Instance-wide settings (app_settings). Missing keys take their default from
 * SETTINGS, so a new install and an upgrade both start with the defaults.
 * Read on every request (2FA policy), so cached; Rampart is one process.
 */
export class SettingsService {
  readonly #db: Db;
  readonly #now: () => Date;
  #cache: Settings | null = null;
  /** Called with the keys that changed and the settings before (e.g. to restart 2FA grace periods). */
  onChange: (changed: SettingKey[], before: Settings) => void = () => {};

  constructor(deps: { db: Db; now?: () => Date }) {
    this.#db = deps.db;
    this.#now = deps.now ?? (() => new Date());
  }

  all(): Settings {
    if (this.#cache) return this.#cache;
    const rows = new Map(this.#db.select().from(schema.appSettings).all().map((r) => [r.key, r.value]));
    const out = {} as Record<string, unknown>;
    for (const [key, def] of Object.entries(SETTINGS)) {
      const parsed = def.schema.safeParse(rows.get(key));
      out[key] = parsed.success ? parsed.data : def.default;
    }
    this.#cache = out as Settings;
    return this.#cache;
  }

  get<K extends SettingKey>(key: K): Settings[K] {
    return this.all()[key];
  }

  /** Returns the keys whose value actually changed. */
  update(patch: Partial<Settings>, actorId: string | null): SettingKey[] {
    const before = this.all();
    const changed = (Object.keys(patch) as SettingKey[]).filter((k) => patch[k] !== undefined && patch[k] !== before[k]);
    const now = this.#now();
    for (const key of changed) {
      const value = patch[key];
      this.#db
        .insert(schema.appSettings)
        .values({ key, value, updatedAt: now, updatedBy: actorId })
        .onConflictDoUpdate({ target: schema.appSettings.key, set: { value, updatedAt: now, updatedBy: actorId } })
        .run();
    }
    this.#cache = null;
    if (changed.length) this.onChange(changed, before);
    return changed;
  }

  /** Drop the cache (tests that write the table directly). */
  invalidate(): void {
    this.#cache = null;
  }
}
