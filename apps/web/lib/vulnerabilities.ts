import type {
  BulkResult,
  CveImageHit,
  ImageScanDetail,
  ImageSecretView,
  ImageVulnRow,
  ScannerStatus,
  ScanStatus,
  ScanTrigger,
  ScanView,
  SeverityCounts5,
  VulnAcceptance,
  VulnerabilitiesResponse,
  VulnerabilityView,
  VulnSeverity,
  WaitingScan,
} from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { ApiRequestError, unwrap } from "./api/errors";

export interface VulnFilters {
  severity?: VulnSeverity[];
  fixable?: boolean;
  pkg?: string;
  accepted?: boolean;
}

export const vulnKeys = {
  all: (envId: string) => ["vulnerabilities", envId] as const,
  list: (envId: string) => ["vulnerabilities", envId, "list"] as const,
  summary: (envId: string) => ["vulnerabilities", envId, "summary"] as const,
  image: (envId: string, imageId: string) =>
    ["vulnerabilities", envId, "image", imageId] as const,
  cves: (envId: string, imageId: string, f: VulnFilters) =>
    ["vulnerabilities", envId, "image", imageId, "cves", f] as const,
  secrets: (envId: string, imageId: string) =>
    ["vulnerabilities", envId, "image", imageId, "secrets"] as const,
  cve: (envId: string, cveId: string) =>
    ["vulnerabilities", envId, "cve", cveId] as const,
  waiting: (envId: string) => ["vulnerabilities", envId, "waiting"] as const,
  scanner: ["scanner", "status"] as const,
};

const v = (envId: string) => api.api.environments[":envId"].vulnerabilities;
/** Route ids are the 64 hex chars, without "sha256:". */
export const imageRouteId = (id: string) => id.replace(/^sha256:/, "");
export const vulnImageHref = (envId: string, imageId: string, tab?: string) =>
  `/env/${envId}/vulnerabilities/${imageRouteId(imageId)}${tab ? `?tab=${tab}` : ""}`;

/** Something is queued or scanning: poll faster. */
const busy = (rows: { status: ScanStatus | "not_scanned" }[] | undefined) =>
  rows?.some((r) => r.status === "queued" || r.status === "scanning");

export const vulnerabilitiesQuery = (envId: string) =>
  queryOptions({
    queryKey: vulnKeys.list(envId),
    queryFn: async (): Promise<VulnerabilitiesResponse> =>
      unwrap(
        await v(envId).$get({ param: { envId } }),
      ) as Promise<VulnerabilitiesResponse>,
    refetchInterval: (q) =>
      busy(q.state.data?.images) || q.state.data?.initial ? 3_000 : 20_000,
  });

/** Queued scans, from Rampart's own database: it answers while the environment's host is away. */
export const waitingScansQuery = (envId: string) =>
  queryOptions({
    queryKey: vulnKeys.waiting(envId),
    queryFn: async (): Promise<WaitingScan[]> =>
      (await unwrap(await v(envId).waiting.$get({ param: { envId } })))
        .scans as WaitingScan[],
    refetchInterval: 15_000,
  });

export const vulnSummaryQuery = (envId: string) =>
  queryOptions({
    queryKey: vulnKeys.summary(envId),
    queryFn: async () =>
      unwrap(await v(envId).summary.$get({ param: { envId } })),
    refetchInterval: 30_000,
    retry: (count, error) =>
      !(error instanceof ApiRequestError && error.status === 403) && count < 2,
  });

export const imageScanQuery = (envId: string, imageId: string) =>
  queryOptions({
    queryKey: vulnKeys.image(envId, imageId),
    queryFn: async (): Promise<ImageScanDetail> =>
      (
        await unwrap(
          await v(envId).images[":imageId"].$get({ param: { envId, imageId } }),
        )
      ).image as ImageScanDetail,
    refetchInterval: (q) => (q.state.data?.active ? 2_000 : 20_000),
    retry: (count, error) =>
      !(
        error instanceof ApiRequestError &&
        (error.status === 404 || error.status === 403)
      ) && count < 3,
  });

function toQuery(f: VulnFilters): Record<string, string> {
  const q: Record<string, string> = {};
  if (f.severity?.length) q.severity = f.severity.join(",");
  if (f.fixable !== undefined) q.fixable = String(f.fixable);
  if (f.accepted !== undefined) q.accepted = String(f.accepted);
  if (f.pkg) q.pkg = f.pkg;
  return q;
}

export const imageCvesQuery = (
  envId: string,
  imageId: string,
  filters: VulnFilters,
) =>
  queryOptions({
    queryKey: vulnKeys.cves(envId, imageId, filters),
    queryFn: async (): Promise<{
      scan: ScanView | null;
      repositories: string[];
      vulnerabilities: VulnerabilityView[];
    }> =>
      unwrap(
        await v(envId).images[":imageId"].cves.$get({
          param: { envId, imageId },
          query: toQuery(filters),
        } as never),
      ) as never,
  });

export const imageSecretsQuery = (envId: string, imageId: string) =>
  queryOptions({
    queryKey: vulnKeys.secrets(envId, imageId),
    queryFn: async (): Promise<ImageSecretView[]> =>
      (
        await unwrap(
          await v(envId).images[":imageId"].secrets.$get({
            param: { envId, imageId },
          }),
        )
      ).secrets as ImageSecretView[],
  });

export const cveHitsQuery = (envId: string, cveId: string) =>
  queryOptions({
    queryKey: vulnKeys.cve(envId, cveId),
    queryFn: async (): Promise<CveImageHit[]> =>
      (
        await unwrap(
          await v(envId).cves[":cveId"].$get({ param: { envId, cveId } }),
        )
      ).images as CveImageHit[],
  });

export const scannerStatusQuery = () =>
  queryOptions({
    queryKey: vulnKeys.scanner,
    queryFn: async (): Promise<ScannerStatus> =>
      (await unwrap(await api.api.scanner.status.$get()))
        .scanner as ScannerStatus,
    refetchInterval: (q) =>
      (q.state.data?.queue.running.length ?? 0) > 0 ||
      q.state.data?.db.state === "updating"
        ? 3_000
        : 30_000,
  });

export const vulnApi = {
  scan: async (
    envId: string,
    imageId: string,
  ): Promise<{
    scan: ScanView;
    outcome: "queued" | "already_queued" | "current";
  }> =>
    unwrap(
      await v(envId).images[":imageId"].scan.$post({
        param: { envId, imageId },
      }),
    ) as never,
  accept: async (
    envId: string,
    body: { repository: string; cveId: string; reason: string; days: number },
  ): Promise<VulnAcceptance> =>
    (
      await unwrap(
        await v(envId).acceptances.$post({ param: { envId }, json: body }),
      )
    ).acceptance as VulnAcceptance,
  revoke: async (envId: string, id: string): Promise<VulnAcceptance> =>
    (
      await unwrap(
        await v(envId).acceptances[":id"].revoke.$post({
          param: { envId, id },
        }),
      )
    ).acceptance as VulnAcceptance,
  cancelScans: async (
    envId: string,
    imageIds: string[],
  ): Promise<BulkResult> =>
    (
      await unwrap(
        await v(envId).waiting.cancel.$post({
          param: { envId },
          json: { imageIds },
        }),
      )
    ).result,
  updateDb: async (): Promise<ScannerStatus> =>
    (await unwrap(await api.api.scanner.db.update.$post()))
      .scanner as ScannerStatus,
};

export const VULN_SEVERITY_LABEL: Record<VulnSeverity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  unknown: "Unknown",
};
export const VULN_SEVERITY_TEXT: Record<VulnSeverity, string> = {
  critical: "text-severity-critical",
  high: "text-severity-high",
  medium: "text-severity-medium",
  low: "text-severity-low",
  unknown: "text-muted-foreground",
};
export const VULN_SEVERITY_BG: Record<VulnSeverity, string> = {
  critical: "bg-severity-critical",
  high: "bg-severity-high",
  medium: "bg-severity-medium",
  low: "bg-severity-low",
  unknown: "bg-status-exited",
};
export const SCAN_STATUS_LABEL: Record<ScanStatus | "not_scanned", string> = {
  queued: "Queued",
  scanning: "Scanning",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  not_scanned: "Not scanned",
};
export const TRIGGER_LABEL: Record<ScanTrigger, string> = {
  manual: "Scan now",
  pull: "After pull",
  event: "New image",
  sweep: "Daily rescan",
  initial: "Initial scan",
};

export const totalCounts = (c: SeverityCounts5 | null) =>
  c ? c.critical + c.high + c.medium + c.low + c.unknown : 0;
export const imageName = (row: Pick<ImageVulnRow, "tags" | "id">) =>
  row.tags[0] ?? `<none> ${row.id.slice(7, 19)}`;

/** CVE-…, GHSA-…: a vulnerability id typed in ⌘K. */
export const VULN_ID_PATTERN =
  /^(CVE-\d{4}-\d{4,}|GHSA(-[23456789cfghjmpqrvwx]{4}){3})$/i;
