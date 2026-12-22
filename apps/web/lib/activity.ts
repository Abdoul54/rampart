"use client";

import type { BulkJob, ImagePullJob, JobStatus, ScannerStatus, StackJobKind, StackSummary } from "@rampart/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { bulkDoing, bulkLatestQuery, bulkOutcome, bulkPill, bulkProgress } from "@/lib/bulk";
import { useCan, useMe } from "@/lib/permissions";
import { pullsQuery } from "@/lib/resources";
import { jobLogHref, stacksQuery } from "@/lib/stacks";
import { scannerStatusQuery } from "@/lib/vulnerabilities";

/**
 * Long-running work in the current environment, for the Activity island:
 * image pulls, stack jobs, bulk actions, the scan queue and the vulnerability DB download.
 * Read from the endpoints the pages already use (jobs live in the API's
 * memory, nothing new is stored). Polls quickly only while something runs.
 */

export type ActivityState = "running" | "succeeded" | "failed";

export interface Activity {
  key: string;
  state: ActivityState;
  /** "Pulling", "Deployed", "Deploy failed". */
  verb: string;
  /** The pill's text when the verb alone is too long for it (the panel and screen readers keep `verb`). */
  short?: string;
  /** The technical name, set in mono: an image ref, a stack name. */
  target: string | null;
  /** Secondary line: "2 more queued", "by Mira Okafor". */
  detail: string | null;
  href: string;
  /** Live output over a WebSocket (pulls and stack jobs). */
  output: { path: string; label: string } | null;
  /** A bulk action: how far it is ("3 of 8"), and the job whose per-item results can be opened. */
  bulk?: { envId: string; jobId: string; progress: string };
}

const RUNNING_VERB: Record<StackJobKind, string> = {
  deploy: "Deploying",
  redeploy: "Redeploying",
  pull: "Pulling images for",
  stop: "Stopping",
  start: "Starting",
  down: "Taking down",
};
const DONE_VERB: Record<StackJobKind, string> = {
  deploy: "Deployed",
  redeploy: "Redeployed",
  pull: "Pulled images for",
  stop: "Stopped",
  start: "Started",
  down: "Took down",
};
const FAILED_VERB: Record<StackJobKind, string> = {
  deploy: "Deploy failed:",
  redeploy: "Redeploy failed:",
  pull: "Image pull failed:",
  stop: "Stop failed:",
  start: "Start failed:",
  down: "Down failed:",
};

/** How long a finished item stays in the island before it folds away. */
const SHOW_DONE_MS = 4_000;
const SHOW_FAILED_MS = 10_000;

const finalState = (s: JobStatus): ActivityState => (s === "succeeded" ? "succeeded" : "failed");

function pullActivity(envId: string, p: ImagePullJob, state: ActivityState): Activity {
  return {
    key: `pull:${p.id}`,
    state,
    verb: state === "running" ? "Pulling" : state === "succeeded" ? "Pulled" : "Pull failed:",
    target: p.ref,
    detail: state === "failed" ? p.error : p.startedBy ? `by ${p.startedBy}` : null,
    href: `/env/${envId}/images`,
    output: { path: `/ws/environments/${envId}/images/pulls/${p.id}/output`, label: `Output of the pull of ${p.ref}` },
  };
}

function stackActivity(envId: string, s: StackSummary, state: ActivityState): Activity | null {
  const job = s.lastJob;
  if (!job) return null;
  return {
    key: `stack:${s.id}:${job.id}`,
    state,
    verb: (state === "running" ? RUNNING_VERB : state === "succeeded" ? DONE_VERB : FAILED_VERB)[job.kind],
    target: s.name,
    detail: state === "failed" ? job.error : job.startedBy ? `by ${job.startedBy}` : null,
    // Finished: its kept log (it stays readable after the island folds away).
    href: state === "running" ? `/env/${envId}/stacks/${s.id}?tab=output` : jobLogHref(envId, s.id, job.id),
    output: { path: `/ws/environments/${envId}/stacks/${s.id}/output`, label: `Output of ${s.name}` },
  };
}

function bulkActivity(envId: string, job: BulkJob): Activity {
  const running = job.status === "running";
  const outcome = bulkOutcome(job.kind, job.counts, job.total);
  return {
    key: `bulk:${job.id}`,
    // Skipped items are the action working as it should; a failure or a cut isn't.
    state: running ? "running" : job.status === "succeeded" ? "succeeded" : "failed",
    verb: running ? bulkDoing(job.kind, job.total) : outcome.title,
    short: bulkPill(job),
    target: null,
    detail: running ? (job.startedBy ? `by ${job.startedBy}` : null) : outcome.description,
    href: `/env/${envId}/${job.kind.split(".")[0]}`,
    output: null,
    bulk: { envId, jobId: job.id, progress: bulkProgress(job) },
  };
}

function scanActivity(envId: string, q: ScannerStatus["queue"]): Activity | null {
  const total = q.running.length + q.queued.length;
  if (total === 0) return null;
  const first = q.running[0] ?? null;
  const more = total - (first ? 1 : 0);
  return {
    key: "scans",
    state: "running",
    verb: first ? "Scanning" : "Waiting to scan",
    // Untagged images have no ref: their short id.
    target: first ? (first.imageRef ?? first.imageId.slice(7, 19)) : null,
    detail: first ? (more > 0 ? `${more} more queued` : null) : `${q.queued.length} ${q.queued.length === 1 ? "image" : "images"} queued`,
    href: `/env/${envId}/vulnerabilities`,
    output: null,
  };
}

function dbActivity(db: ScannerStatus["db"]): Activity | null {
  if (db.state !== "updating") return null;
  return {
    key: "db",
    state: "running",
    // The pill shows only the verb when there is no technical name: say what it is.
    verb: db.downloadedAt ? "Updating the vulnerability database" : "Downloading the vulnerability database",
    short: db.downloadedAt ? "Updating CVE database" : "Downloading CVE database",
    target: null,
    // A first download is the long one (hundreds of MB); later ones are deltas.
    detail: db.downloadedAt ? null : "first time: a few minutes",
    href: "/settings/scanner",
    output: null,
  };
}

const anyRunning = (jobs: { status: JobStatus }[] | undefined) => Boolean(jobs?.some((j) => j.status === "running"));

/** `hold`: the panel is open, so nothing folds away while someone reads it. */
export function useActivities(envId: string | null, { hold = false }: { hold?: boolean } = {}) {
  const me = useMe();
  const canPull = useCan("images:pull", envId);
  const canStacks = useCan("stacks:read", envId);
  const canContainers = useCan("containers:read", envId);
  const canScanner = me.permissions.includes("scans:read");
  const id = envId ?? "";

  const pulls = useQuery({
    ...pullsQuery(id),
    enabled: Boolean(envId) && canPull,
    refetchInterval: (q) => (anyRunning(q.state.data) ? 2_000 : 15_000),
  });
  const stacks = useQuery({
    ...stacksQuery(id),
    enabled: Boolean(envId) && canStacks,
    refetchInterval: (q) => (anyRunning(q.state.data?.stacks.flatMap((s) => (s.lastJob ? [s.lastJob] : []))) ? 2_000 : 20_000),
  });
  const bulk = useQuery({ ...bulkLatestQuery(id), enabled: Boolean(envId) && canContainers });
  const scanner = useQuery({ ...scannerStatusQuery(), enabled: canScanner });

  const running = useMemo<Activity[]>(() => {
    if (!envId) return [];
    const out: Activity[] = [];
    for (const p of pulls.data ?? []) if (p.status === "running") out.push(pullActivity(envId, p, "running"));
    for (const s of stacks.data?.stacks ?? []) {
      if (s.lastJob?.status !== "running") continue;
      const a = stackActivity(envId, s, "running");
      if (a) out.push(a);
    }
    if (bulk.data?.status === "running") out.push(bulkActivity(envId, bulk.data));
    if (scanner.data) {
      const db = dbActivity(scanner.data.db);
      if (db) out.push(db);
      const scans = scanActivity(envId, scanner.data.queue);
      if (scans) out.push(scans);
    }
    return out;
  }, [envId, pulls.data, stacks.data, bulk.data, scanner.data]);

  // What finished since the last poll: shown briefly with its outcome. Only
  // work seen running in this tab counts, so a page load never replays old jobs.
  const [recent, setRecent] = useState<(Activity & { until: number })[]>([]);
  const holding = useRef(hold);
  holding.current = hold;
  const seen = useRef(new Map<string, Activity>());
  useEffect(() => {
    if (!envId) return;
    const now = Date.now();
    const current = new Set(running.map((a) => a.key));
    const finished: (Activity & { until: number })[] = [];
    for (const [key, before] of seen.current) {
      if (current.has(key)) continue;
      seen.current.delete(key);
      const done = resolveFinished(envId, before, pulls.data, stacks.data?.stacks, bulk.data, scanner.data);
      if (done) finished.push({ ...done, until: now + (done.state === "failed" ? SHOW_FAILED_MS : SHOW_DONE_MS) });
    }
    for (const a of running) seen.current.set(a.key, a);
    // While held, what's showing stays, even past its time.
    if (finished.length) setRecent((r) => [...finished, ...r.filter((x) => holding.current || x.until > now)]);
  }, [envId, running, pulls.data, stacks.data, bulk.data, scanner.data]);

  // Fold finished items away when their time is up; not while held, and a
  // moment's grace after (closing the panel doesn't make things vanish at once).
  const held = useRef(hold);
  useEffect(() => {
    const released = held.current && !hold;
    held.current = hold;
    if (!recent.length || hold) return;
    if (released) {
      const grace = Date.now() + 2_000;
      if (recent.some((r) => r.until < grace)) {
        setRecent((r) => r.map((x) => ({ ...x, until: Math.max(x.until, grace) })));
        return;
      }
    }
    const next = Math.min(...recent.map((r) => r.until));
    const t = setTimeout(() => setRecent((r) => r.filter((x) => x.until > Date.now())), Math.max(0, next - Date.now()));
    return () => clearTimeout(t);
  }, [recent, hold]);

  // Switching environment: nothing carries over.
  useEffect(() => {
    seen.current.clear();
    setRecent([]);
  }, [envId]);

  return { running, recent: recent as Activity[] };
}

function resolveFinished(
  envId: string,
  before: Activity,
  pulls: ImagePullJob[] | undefined,
  stacks: StackSummary[] | undefined,
  bulk: BulkJob | null | undefined,
  scanner: ScannerStatus | undefined,
): Activity | null {
  if (before.key.startsWith("pull:")) {
    const p = pulls?.find((x) => `pull:${x.id}` === before.key);
    return p && p.status !== "running" ? pullActivity(envId, p, finalState(p.status)) : null;
  }
  if (before.key.startsWith("stack:")) {
    const s = stacks?.find((x) => x.lastJob && `stack:${x.id}:${x.lastJob.id}` === before.key);
    return s?.lastJob && s.lastJob.status !== "running" ? stackActivity(envId, s, finalState(s.lastJob.status)) : null;
  }
  if (before.key.startsWith("bulk:")) {
    return bulk && `bulk:${bulk.id}` === before.key && bulk.status !== "running" ? bulkActivity(envId, bulk) : null;
  }
  if (before.key === "scans") {
    return { ...before, state: "succeeded", verb: "Scans finished", target: null, detail: null };
  }
  if (before.key === "db" && scanner) {
    const failed = scanner.db.state === "error";
    return {
      ...before,
      state: failed ? "failed" : "succeeded",
      verb: failed ? "Vulnerability database update failed" : "Vulnerability database updated",
      short: failed ? "CVE database failed" : "CVE database updated",
      detail: failed ? scanner.db.error : null,
    };
  }
  return null;
}
