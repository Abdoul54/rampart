import type { Db } from "@rampart/db";
import type { AuthEvents } from "../../lib/auth.ts";
import { dockerEndpointTargets, OutboundGuard, type ProtectedTarget, type Resolver, selfTargets } from "../../lib/outbound/guard.ts";
import { guardedRequest } from "../../lib/outbound/http.ts";
import { guardedSendMail } from "../../lib/outbound/smtp.ts";
import type { SecretBox } from "../../lib/secret-box.ts";
import type { AgentService } from "../agents/service.ts";
import type { HealthMonitor } from "../environments/health.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { PolicyService } from "../policies/service.ts";
import type { PostureEvaluator } from "../posture/evaluator.ts";
import type { ScannerService } from "../scanner/service.ts";
import type { SettingsService } from "../settings/service.ts";
import type { StackService } from "../stacks/service.ts";
import type { UsersService } from "../users/service.ts";
import type { NotificationFact } from "./facts.ts";
import type { Outbound } from "./senders.ts";
import { NotificationService } from "./service.ts";
import { AuditWatch, EnvironmentWatch, FailedLoginWatch } from "./watchers.ts";

export interface NotificationWiring {
  db: Db;
  box: SecretBox;
  settings: SettingsService;
  environments: EnvironmentService;
  /** BETTER_AUTH_URL when set (links in messages). */
  publicUrl: string | null;
  /** DOCKER_HOST, the endpoint Rampart was pointed at. */
  dockerHost: string | undefined;
  /** Running in a container (its own addresses are all off limits). */
  inContainer: boolean;
  /** Ports Rampart listens on (its addresses on those ports are off limits outside a container). */
  listenPorts: number[];
  resolve?: Resolver;
  /** Tests: replace the network entirely. */
  outbound?: Outbound;
  /** Tests: let the guard through to a mock server. */
  testAllow?: (address: string, port: number) => boolean;
  now?: () => Date;
  log?: (message: string) => void;
  pollMs?: number;
}

/**
 * The outbound guard, the notification service and the watchers. Event
 * sources are connected with connectNotificationSources().
 */
export function createNotifications(deps: NotificationWiring) {
  const self = selfTargets({ inContainer: deps.inContainer, ports: deps.listenPorts });
  const protectedTargets = (): ProtectedTarget[] => {
    const out: ProtectedTarget[] = [];
    if (deps.dockerHost) out.push(...dockerEndpointTargets(deps.dockerHost, "the Docker endpoint Rampart uses (DOCKER_HOST)"));
    for (const env of deps.environments.list()) out.push(...dockerEndpointTargets(env.endpoint, `the Docker endpoint of environment ${JSON.stringify(env.name)}`));
    out.push(...self);
    return out;
  };
  const guard = new OutboundGuard({
    allowlist: () => deps.settings.get("notifications.private_hosts"),
    protectedTargets,
    ...(deps.resolve ? { resolve: deps.resolve } : {}),
    ...(deps.testAllow ? { testAllow: deps.testAllow } : {}),
  });
  const outbound: Outbound = deps.outbound ?? {
    request: (req) => guardedRequest(guard, req),
    sendMail: (msg) => guardedSendMail(guard, msg),
  };
  const notifications = new NotificationService({
    db: deps.db,
    box: deps.box,
    outbound,
    guard,
    settings: deps.settings,
    publicUrl: deps.publicUrl,
    environments: deps.environments,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.pollMs ? { pollMs: deps.pollMs } : {}),
  });
  const emit = (fact: NotificationFact) => notifications.emit(fact);
  const environmentWatch = new EnvironmentWatch({ emit, ...(deps.now ? { now: deps.now } : {}) });
  const logins = new FailedLoginWatch({ db: deps.db, emit, ...(deps.now ? { now: deps.now } : {}) });
  const auditWatch = new AuditWatch({ db: deps.db, emit, ...(deps.log ? { log: deps.log } : {}) });
  return { guard, outbound, notifications, emit, environmentWatch, logins, auditWatch };
}

export type Notifications = ReturnType<typeof createNotifications>;

/** Connect every event source to the notification service. */
export function connectNotificationSources(
  n: Notifications,
  sources: {
    monitor: HealthMonitor;
    evaluator: PostureEvaluator;
    scanner: ScannerService;
    stacks: StackService;
    policies: PolicyService;
    users: UsersService;
    agents?: AgentService | undefined;
    authEvents?: AuthEvents | undefined;
  },
): void {
  sources.monitor.onChecked = (env, snapshot) => n.environmentWatch.observe(env.id, snapshot.status, snapshot.error?.code ?? null);
  sources.evaluator.onTransitions = (envId, transitions) => {
    // New findings, and regressions (fixed, then violated again). A container
    // coming back (removed -> open) isn't news.
    const fresh = transitions.filter((t) => t.to === "open" && (t.from === null || t.from === "fixed"));
    for (const severity of ["critical", "high"] as const) {
      const findings = fresh.filter((t) => t.severity === severity).map((t) => ({ id: t.findingId, ruleId: t.ruleId, subject: t.subject }));
      if (findings.length) n.emit({ type: "finding.new", envId, severity, findings });
    }
  };
  sources.scanner.notify = n.emit;
  sources.stacks.notify = n.emit;
  sources.policies.notify = n.emit;
  sources.users.notify = n.emit;
  if (sources.agents) sources.agents.notify = n.emit;
  if (sources.authEvents) {
    sources.authEvents.signInFailed = (info) => n.logins.signInFailed(info);
    sources.authEvents.twoFactorFailed = () => n.logins.twoFactorFailed();
    sources.authEvents.rateLimited = (info) => n.logins.rateLimited(info);
  }
}
