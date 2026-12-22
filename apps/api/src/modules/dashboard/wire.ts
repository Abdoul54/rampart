import type { Db } from "@rampart/db";
import type { UserNotices } from "../account/notices.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { PostureEvaluator } from "../posture/evaluator.ts";
import type { PostureService } from "../posture/service.ts";
import type { ScannerService } from "../scanner/service.ts";
import { DashboardService } from "./service.ts";
import { SnapshotService } from "./snapshots.ts";

/** Builds the dashboard services and hooks the daily snapshot onto the evaluator. */
export function createDashboard(deps: {
  db: Db;
  environments: EnvironmentService;
  posture: PostureService;
  evaluator: PostureEvaluator;
  scanner: ScannerService;
  notices: UserNotices;
  now?: () => Date;
}): { snapshots: SnapshotService; dashboard: DashboardService } {
  const { scanner } = deps;
  const criticalCves = async (envId: string) => (await scanner.summary(envId)).critical.count;
  const now = deps.now ? { now: deps.now } : {};
  const snapshots = new SnapshotService({ db: deps.db, posture: deps.posture, evaluator: deps.evaluator, criticalCves, ...now });
  const dashboard = new DashboardService({
    db: deps.db,
    environments: deps.environments,
    posture: deps.posture,
    evaluator: deps.evaluator,
    snapshots,
    notices: deps.notices,
    scanner: { criticalCves, newCriticalCves: (envId, since) => scanner.newCriticalCves(envId, since) },
    ...now,
  });
  deps.evaluator.onEvaluated = (envId) => snapshots.record(envId).then(() => {});
  return { snapshots, dashboard };
}
