/**
 * Rampart's security rules engine. Pure: it takes container inspect JSON or
 * a parsed compose file and returns violations. No Docker, no database, no
 * filesystem (CLAUDE.md rule 6).
 */

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CATEGORIES = ["privileges", "isolation", "resources", "reliability", "filesystem", "network", "supply-chain", "secrets"] as const;
export type Category = (typeof CATEGORIES)[number];

/** One rule failing on one container or service. `detail` never contains env values, only names. */
export interface Violation {
  detail: string;
  /** Overrides the rule's severity when a rule has graded outcomes (RP-C014). */
  severity?: Severity;
}

export interface Rule {
  /** Stable id, e.g. RP-C001. Never reused for a different check. */
  id: string;
  title: string;
  /** The highest severity the rule reports. */
  severity: Severity;
  category: Category;
  /** What it means, in one plain sentence (no jargon): shown first. */
  summary: string;
  /** Why it matters: what could happen, in plain words. */
  description: string;
  /** The precise technical detail, for readers who want it. */
  technical?: string;
  remediation: {
    text: string;
    /** A compose snippet showing the fix. */
    compose: string;
  };
  checkContainer?: (inspect: ContainerInspect, runtime: ContainerRuntime) => Violation | null;
  checkCompose?: (service: ComposeService, project: ComposeProject, ctx: ComposeContext) => Violation | null;
  /** Image rules (RP-I…): judged from the latest scan of the container's image. */
  checkImage?: (facts: ImageScanFacts) => Violation | null;
  /**
   * Also judge deployed Rampart stacks from their stored compose file. Used
   * when the compose file knows something the container doesn't (whether an
   * env value was written literally or interpolated).
   */
  composeAtRuntime?: boolean;
}

/** The parts of `docker inspect <container>` the rules read. */
export interface ContainerInspect {
  Id: string;
  Name: string;
  /** The image id (sha256:…) the container runs. */
  Image?: string | null;
  Config: {
    User?: string | null;
    Image?: string | null;
    Env?: string[] | null;
    Labels?: Record<string, string> | null;
    Healthcheck?: { Test?: string[] | null } | null;
    ExposedPorts?: Record<string, unknown> | null;
  };
  HostConfig: {
    Privileged?: boolean | null;
    NetworkMode?: string | null;
    PidMode?: string | null;
    IpcMode?: string | null;
    CapAdd?: string[] | null;
    SecurityOpt?: string[] | null;
    Memory?: number | null;
    NanoCpus?: number | null;
    CpuQuota?: number | null;
    CpusetCpus?: string | null;
    ReadonlyRootfs?: boolean | null;
    PortBindings?: Record<string, { HostIp?: string | null; HostPort?: string | null }[] | null> | null;
    PublishAllPorts?: boolean | null;
  };
  Mounts?: { Type?: string | null; Source?: string | null; Destination?: string | null; RW?: boolean | null }[] | null;
}

/**
 * What the caller observed on a running container, beyond its inspect JSON.
 * Every field is optional: unknown means "judge from the configuration".
 */
export interface ContainerRuntime {
  /**
   * User of the container's main process (PID 1) as `docker top` reports it:
   * a name ("root", "nobody") or a numeric uid. Images that start as root and
   * switch to another user before their workload runs (gosu, su-exec, setpriv)
   * show that user here. Left unset when it can't be trusted (user namespace
   * remapping, a container that just started) or wasn't observed.
   */
  mainProcessUser?: string | null;
}

export interface ComposeVolume {
  type: "bind" | "volume" | "tmpfs" | "other";
  source: string | null;
  target: string;
  readOnly: boolean;
}

export interface ComposePort {
  /** Container port or range, e.g. "5432" or "8000-8010". */
  target: string;
  /** null: compose picks a host port. */
  published: string | null;
  /** null: all interfaces. */
  hostIp: string | null;
}

export interface ComposeEnvVar {
  name: string;
  /** literal: written in the compose file. interpolated: `${VAR}`. env_file: from an env_file. */
  source: "literal" | "interpolated" | "env_file";
  /** No value at all (`- NAME`, `NAME:`, `NAME=`). */
  empty: boolean;
}

/** One compose service, normalized from either short or long syntax, after interpolation. */
export interface ComposeService {
  name: string;
  image: string | null;
  privileged: boolean;
  user: string | null;
  networkMode: string | null;
  pid: string | null;
  ipc: string | null;
  capAdd: string[];
  securityOpt: string[];
  memoryLimit: boolean;
  cpuLimit: boolean;
  healthcheck: "defined" | "disabled" | "absent";
  readOnly: boolean;
  volumes: ComposeVolume[];
  ports: ComposePort[];
  environment: ComposeEnvVar[];
  labels: Record<string, string>;
}

export interface ComposeProject {
  name: string;
  services: ComposeService[];
}

/** What the caller knows about images that are already on the host (no pulls). */
/**
 * What a scan says about an image, as the caller computed it: vulnerability
 * ids per bucket with accepted ones already left out, and where secrets were
 * found (never the secret itself). Unscanned images have no facts.
 */
export interface ImageScanFacts {
  criticalFixable: string[];
  criticalUnfixed: string[];
  highFixable: string[];
  secrets: { path: string; title: string; ruleId: string }[];
}

export interface ImageFacts {
  user: string;
  healthcheck: boolean;
}

export interface ComposeContext {
  /** Keyed by the image reference as written in the compose file (after interpolation). */
  images?: Record<string, ImageFacts | undefined>;
}

/** Who a finding is about. Never the container id, so findings survive recreates. */
export interface Subject {
  type: "service" | "container";
  /** `project/service` or the container name. */
  ref: string;
  project: string | null;
  service: string | null;
}
