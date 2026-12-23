"use client";

import type { ChangedFinding, EnvironmentChanges } from "@rampart/shared";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";
import { SeverityLabel } from "@/components/posture/parts";
import { changesQuery, formatLocal } from "@/lib/dashboard";
import { findingHref } from "@/lib/posture";
import { vulnImageHref } from "@/lib/vulnerabilities";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { FOCUS_ROW } from "@rampart/ui/lib/focus";

/** Findings listed per group (worst first); the rest is a link to Posture. */
const SHOWN = 5;
const ROW =
  "flex h-10 touch:h-11 items-center gap-3 border-b border-row-divider px-4 text-sm last:border-b-0";
const LINK_ROW = `${ROW} hover:bg-group-header/60 ${FOCUS_ROW}`;

function Group({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <div>
      <h3 className="flex h-7 items-center gap-2 border-b border-border px-4 text-xs text-muted-foreground">
        {title}
        <span className="font-mono tabular-nums">{count}</span>
      </h3>
      <ul>{children}</ul>
    </div>
  );
}

function When({ iso }: { iso: string }) {
  return (
    <time
      dateTime={iso}
      className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
    >
      {formatLocal(iso)}
    </time>
  );
}

function FindingItems({
  envId,
  items,
  more,
}: {
  envId: string;
  items: ChangedFinding[];
  more: number;
}) {
  return (
    <>
      {items.map((f) => (
        <li key={f.id}>
          <Link href={findingHref(envId, f.id)} className={LINK_ROW}>
            <SeverityLabel severity={f.severity} className="w-16 shrink-0" />
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              {f.ruleId}
            </span>
            <span className="truncate text-foreground">{f.title}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {f.subject}
            </span>
            <When iso={f.at} />
          </Link>
        </li>
      ))}
      {more > 0 && (
        <li className={cn(ROW, "text-xs text-muted-foreground")}>
          and {more} more:{" "}
          <Link
            href={`/env/${envId}/posture`}
            className="underline underline-offset-4 hover:text-foreground"
          >
            all findings
          </Link>
        </li>
      )}
    </>
  );
}

const ACTION_LABEL = {
  deploy: "Deployed",
  down: "Took down",
  create: "Created",
  delete: "Deleted",
} as const;

function containerDelta(
  c: NonNullable<EnvironmentChanges["containers"]>,
): string | null {
  const { before, now } = c.counts;
  if (!before || !now) return null;
  if (before.total === now.total && before.running === now.running) return null;
  return `${before.running}/${before.total} → ${now.running}/${now.total} running/total since yesterday's snapshot`;
}

/**
 * The last 24 hours: findings, new critical CVEs, deploys and containers, from
 * existing history. On an environment's first day everything Rampart found is
 * "new", which would only repeat the Posture list above: it says so once and
 * keeps the rest (deploys, removals, CVEs).
 */
export function WhatChanged({ envId, createdAt }: { envId: string; createdAt: string }) {
  const { data, isPending, error } = useQuery(changesQuery(envId));
  let body: ReactNode;
  if (isPending) {
    body = (
      <SkeletonRows label="Loading what changed" rows={3} columns={3} />
    );
  } else if (error || !data) {
    body = (
      <p className="flex h-11 items-center px-4 text-xs text-muted-foreground">
        Couldn&apos;t load what changed.
      </p>
    );
  } else {
    const { findings, cves, deploys, containers } = data;
    const firstDay = createdAt > data.since;
    const delta = containers ? containerDelta(containers) : null;
    // On the first day every container "appeared": not news.
    const appeared = firstDay ? [] : (containers?.appeared ?? []);
    const containerCount = containers
      ? containers.removed.length +
        appeared.length +
        containers.disappeared.length +
        (delta ? 1 : 0)
      : 0;
    const groups: ReactNode[] = [];
    if (findings?.openedCount && !firstDay)
      groups.push(
        <Group key="opened" title="New findings" count={findings.openedCount}>
          <FindingItems
            envId={envId}
            items={findings.opened.slice(0, SHOWN)}
            more={
              findings.openedCount - Math.min(SHOWN, findings.opened.length)
            }
          />
        </Group>,
      );
    if (findings?.fixedCount)
      groups.push(
        <Group key="fixed" title="Fixed findings" count={findings.fixedCount}>
          <FindingItems
            envId={envId}
            items={findings.fixed.slice(0, SHOWN)}
            more={findings.fixedCount - Math.min(SHOWN, findings.fixed.length)}
          />
        </Group>,
      );
    if (cves?.items.length)
      groups.push(
        <Group key="cves" title="New critical CVEs" count={cves.items.length}>
          {cves.items.map((c) => {
            const image = c.images[0];
            return (
              <li key={c.cveId}>
                <Link
                  href={
                    image
                      ? `${vulnImageHref(envId, image.id)}?cve=${encodeURIComponent(c.cveId)}`
                      : `/env/${envId}/vulnerabilities`
                  }
                  className={LINK_ROW}
                >
                  <SeverityLabel
                    severity="critical"
                    className="w-16 shrink-0"
                  />
                  <span className="shrink-0 font-mono text-xs text-foreground">
                    {c.cveId}
                  </span>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {c.images.map((i) => i.name).join(", ")}
                  </span>
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {c.fixable ? "Fix available" : "No fix yet"}
                  </span>
                </Link>
              </li>
            );
          })}
        </Group>,
      );
    if (deploys?.length)
      groups.push(
        <Group key="deploys" title="Stacks" count={deploys.length}>
          {deploys.map((d) => (
            <li key={`${d.at}-${d.stack}-${d.action}`} className={ROW}>
              <span className="w-20 shrink-0 text-muted-foreground">
                {ACTION_LABEL[d.action]}
              </span>
              <span className="truncate font-mono text-xs text-foreground">
                {d.stack}
              </span>
              {d.outcome === "failure" && (
                <ErrorText as="span" className="shrink-0 text-xs">
                  failed
                </ErrorText>
              )}
              {d.actor && (
                <span className="truncate text-xs text-muted-foreground">
                  by {d.actor.name}
                </span>
              )}
              <When iso={d.at} />
            </li>
          ))}
        </Group>,
      );
    if (containers && containerCount)
      groups.push(
        <Group key="containers" title="Containers" count={containerCount}>
          {containers.removed.map((r) => (
            <li key={`${r.at}-${r.name}`} className={ROW}>
              <span className="w-20 shrink-0 text-muted-foreground">
                Removed
              </span>
              <span className="truncate font-mono text-xs text-foreground">
                {r.name}
              </span>
              {r.actor && (
                <span className="truncate text-xs text-muted-foreground">
                  by {r.actor.name}
                </span>
              )}
              <When iso={r.at} />
            </li>
          ))}
          {appeared.map((s) => (
            <li key={`a-${s}`} className={ROW}>
              <span className="w-20 shrink-0 text-muted-foreground">New</span>
              <span className="truncate font-mono text-xs text-foreground">
                {s}
              </span>
            </li>
          ))}
          {containers.disappeared.map((s) => (
            <li key={`d-${s}`} className={ROW}>
              <span className="w-20 shrink-0 text-muted-foreground">Gone</span>
              <span className="truncate font-mono text-xs text-foreground">
                {s}
              </span>
            </li>
          ))}
          {delta && (
            <li className={cn(ROW, "text-xs text-muted-foreground")}>
              {delta}
            </li>
          )}
        </Group>,
      );
    const intro = firstDay ? (
      <p key="first-day" className="flex min-h-11 items-center px-4 py-2 text-xs text-muted-foreground">
        First day for this environment: everything Rampart found so far is new,
        and listed under Posture. From tomorrow, this shows what changed.
      </p>
    ) : null;
    body = groups.length ? (
      [intro, ...groups]
    ) : intro ? (
      intro
    ) : (
      <p className="flex h-11 items-center px-4 text-xs text-muted-foreground">
        Nothing changed in the last 24 hours
        {cves && !cves.available
          ? " (new CVEs unknown: Docker didn't answer)"
          : ""}
        .
      </p>
    );
  }
  return (
    <section
      aria-labelledby="changes-heading"
      className="border-b border-border"
    >
      <h2
        id="changes-heading"
        className="flex h-8 items-center justify-between bg-group-header px-4 text-xs font-medium text-muted-foreground"
      >
        What changed since yesterday
        <span className="font-normal">Last 24 hours</span>
      </h2>
      {body}
    </section>
  );
}
