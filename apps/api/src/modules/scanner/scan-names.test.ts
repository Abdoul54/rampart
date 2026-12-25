import { type Db, eq, schema } from "@rampart/db";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, FakeEngine, onlineDocker } from "../../test/harness.ts";
import { emptyDatabase080 } from "../../test/upgrade.ts";

/*
 * Until 0.8.1, images that arrived together were all scanned under the first
 * one's name (scans.image_ref). Their results never depended on it.
 */

const SOCK = "unix:///var/run/a.sock";
const CVE = "CVE-2021-36159";
const json = async (res: Response) => (await res.json()) as Record<string, any>;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

type Row = { image: string; ref: string | null; trigger: string; status?: string; repositories?: string[] };
function addScans(db: Db, rows: Row[]) {
  const scan = db.$client.prepare(
    `insert into scans (id,environment_id,image_id,image_ref,repositories,repo_digests,scanner,status,"trigger",queued_at,finished_at,summary)
     values (?,'e1',?,?,?,'[]','trivy',?,?,?,?,null)`,
  );
  const vuln = db.$client.prepare(
    `insert into vulnerabilities (id,scan_id,cve_id,pkg_name,target,installed_version,fixed_version,severity) values (?,?,?,'apk-tools','alpine 3.10.0','2.10.4-r1','2.10.7-r0','critical')`,
  );
  rows.forEach((r, i) => {
    const status = r.status ?? "done";
    scan.run(`s${i}`, r.image, r.ref, JSON.stringify(r.repositories ?? []), status, r.trigger, i, status === "done" ? i + 1 : null);
    if (status === "done") vuln.run(`v${i}`, `s${i}`, CVE);
  });
}

/** A host with these images in use, and a 0.8.0 database that scanned them. */
async function upgraded(tags: string[], rows: (ids: Record<string, string>) => Row[], opts: { online?: boolean } = {}) {
  const engine = new FakeEngine();
  const ids: Record<string, string> = {};
  for (const tag of tags) {
    ids[tag] = engine.resources.addImage({ tags: [tag], size: 1_000 });
    engine.add({ name: tag.replace(/\W/g, "-"), imageId: ids[tag], image: tag });
  }
  const db = emptyDatabase080();
  db.$client.prepare("insert into environments (id,name,endpoint,created_at,updated_at) values ('e1','alpha',?,0,0)").run(SOCK);
  db.$client.prepare("insert into users (id,name,email,created_at,updated_at) values ('u1','Ada','ada@example.com',0,0)").run();
  addScans(db, rows(ids));
  db.$client
    .prepare("insert into cve_acceptances (id,environment_id,repository,cve_id,reason,accepted_by,accepted_at,accepted_until) values ('a1','e1','docker.io/library/shop-app',?,'Not reachable in this image','u1',0,?)")
    .run(CVE, Date.now() + 86_400_000);
  const h = createHarness({ db });
  cleanups.push(() => h.scanner.stop());
  if (opts.online !== false) h.docker.set(SOCK, onlineDocker({}, engine));
  await h.monitor.checkAll();
  /** The names of the scans 0.8.0 left, in the order given. */
  const refs = () => (db.$client.prepare("select image_ref from scans where id glob 's[0-9]' order by id").all() as { image_ref: string | null }[]).map((r) => r.image_ref);
  return { h, db, engine, ids, refs };
}

describe("names saved by 0.8.0 and older", () => {
  it("are taken from the host again at the first start, without scanning anything again", async () => {
    const t = await upgraded(["shop-app:1", "shop-db:1", "tools:1", "nginx:latest"], (ids) => [
      { image: ids["shop-app:1"]!, ref: "shop-app:1", trigger: "event" },
      { image: ids["shop-db:1"]!, ref: "shop-app:1", trigger: "event" },
      // Someone pressed "Scan now" while it was queued: the scan became theirs and kept the name.
      { image: ids["tools:1"]!, ref: "shop-app:1", trigger: "manual" },
      // Named after the image's own tag at the time: never wrong, so it stays.
      { image: ids["nginx:latest"]!, ref: "nginx:1.29", trigger: "sweep" },
      // Gone from the host: nobody can tell any more.
      { image: `sha256:${"d".repeat(64)}`, ref: "shop-app:1", trigger: "event" },
    ]);
    await t.h.scanner.syncEnvironments();
    expect(t.refs()).toEqual(["shop-app:1", "shop-db:1", "tools:1", "nginx:1.29", null]);
    expect(t.db.select().from(schema.scans).all()).toHaveLength(5);
    expect(t.h.trivy.calls).toEqual([]);
  });

  it("wait for the host: until it answers, a scan has no name rather than another image's", async () => {
    const t = await upgraded(["shop-app:1", "shop-db:1"], (ids) => [{ image: ids["shop-db:1"]!, ref: "shop-app:1", trigger: "event" }], { online: false });
    await t.h.scanner.syncEnvironments();
    expect(t.refs()).toEqual([null]);
    t.h.docker.set(SOCK, onlineDocker({}, t.engine));
    await t.h.monitor.checkAll();
    await t.h.scanner.syncEnvironments();
    expect(t.refs()[0]).toBe("shop-db:1");
  });

  it("never made an acceptance cover another image: that goes by the image's own repositories", async () => {
    const t = await upgraded(["shop-app:1", "shop-db:1"], (ids) => [
      { image: ids["shop-app:1"]!, ref: "shop-app:1", trigger: "event", repositories: ["docker.io/library/shop-app"] },
      { image: ids["shop-db:1"]!, ref: "shop-app:1", trigger: "event", repositories: ["docker.io/library/shop-db"] },
    ]);
    // As 0.8.0 had it, the wrong name back in place.
    t.db.update(schema.scans).set({ imageRef: "shop-app:1" }).where(eq(schema.scans.id, "s1")).run();
    await t.h.createUser("viewer@example.com", [{ role: "viewer" }]);
    const { cookie } = await t.h.login("viewer@example.com");
    const cves = async (tag: string) =>
      (await json(await t.h.request(t.h.app, `/api/environments/e1/vulnerabilities/images/${t.ids[tag]}/cves`, { cookie }))).vulnerabilities as Record<string, any>[];
    expect(await cves("shop-app:1")).toMatchObject([{ cveId: CVE, acceptance: { repository: "docker.io/library/shop-app" } }]);
    expect(await cves("shop-db:1")).toMatchObject([{ cveId: CVE, acceptance: null }]);
    const facts = t.h.scanner.imageFacts("e1", [{ imageId: t.ids["shop-db:1"]!, repositories: ["docker.io/library/shop-db"] }]);
    expect(facts.get(t.ids["shop-db:1"]!)?.criticalFixable).toEqual([CVE]);
  });
});
