"use client";

import { MotionLayoutProvider } from "@rampart/ui/components/motion-provider";
import { useQuery } from "@tanstack/react-query";
import { m } from "motion/react";
import { BellIcon, BoxIcon, BugIcon, DatabaseIcon, LayersIcon, LayoutGridIcon, NetworkIcon, PackageIcon, ScanSearchIcon, ScrollTextIcon, ServerIcon, ShieldCheckIcon, ShieldIcon, UsersIcon } from "lucide-react";
import { useParams } from "next/navigation";
import { useCan } from "@/lib/permissions";
import { notificationSettingsQuery } from "@/lib/notifications";
import { postureQuery } from "@/lib/posture";
import { vulnSummaryQuery } from "@/lib/vulnerabilities";
import { NavIndicatorScope, NavLink } from "./nav-link";

/** Open findings for the badge; hidden until the first evaluation. */
function PostureLink({ envId }: { envId: string }) {
  const { data } = useQuery(postureQuery(envId));
  const open = data?.evaluatedAt ? data.counts.critical + data.counts.high + data.counts.medium + data.counts.low : null;
  return (
    <NavLink
      href={`/env/${envId}/posture`}
      icon={<ShieldIcon />}
      badge={open === null ? null : <span aria-label={`${open} open findings`}>{open}</span>}
    >
      Posture
    </NavLink>
  );
}

/** Badge: distinct critical CVEs in images in use (not accepted). */
function VulnerabilitiesLink({ envId }: { envId: string }) {
  const { data } = useQuery(vulnSummaryQuery(envId));
  const critical = data ? data.critical.count : null;
  return (
    <NavLink
      href={`/env/${envId}/vulnerabilities`}
      icon={<BugIcon />}
      badge={critical ? <span aria-label={`${critical} critical vulnerabilities`} className="text-severity-critical">{critical}</span> : null}
    >
      Vulnerabilities
    </NavLink>
  );
}

/** Badge: channels paused after repeated failures. */
function NotificationsLink() {
  const { data } = useQuery(notificationSettingsQuery());
  const paused = data?.pausedChannels ?? 0;
  return (
    <NavLink
      href="/settings/notifications"
      icon={<BellIcon />}
      badge={
        paused ? (
          <span aria-label={`${paused} paused`} className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-status-restarting" />
            {paused} paused
          </span>
        ) : null
      }
    >
      Notifications
    </NavLink>
  );
}

export function SidebarNav({
  canManageEnvironments,
  canReadAudit,
  canReadScanner,
  canReadUsers,
  canManageNotifications,
  fallbackEnvId,
}: {
  canManageEnvironments: boolean;
  canReadAudit: boolean;
  /** Global scans:read (the scanner status page). */
  canReadScanner?: boolean;
  /** Global users:read (admins). */
  canReadUsers?: boolean;
  /** Global notifications:manage (admins). */
  canManageNotifications?: boolean;
  fallbackEnvId?: string;
}) {
  const params = useParams<{ envId?: string }>();
  const envId = params.envId ?? fallbackEnvId;
  const canPosture = useCan("posture:read", envId ?? null);
  const canScans = useCan("scans:read", envId ?? null);
  return (
    <MotionLayoutProvider>
      <NavIndicatorScope>
        {/*
          The one part of the sidebar that scrolls, so a short window keeps the
          logo, search and environment above it and the account menu below.
          layoutScroll: the active-link indicator measures through the scroll.
        */}
        <m.nav aria-label="Main" layoutScroll className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-2 pb-2">
          {envId && (
            <div className="flex flex-col gap-px">
              <NavLink href={`/env/${envId}`} icon={<LayoutGridIcon />}>
                Overview
              </NavLink>
              <NavLink href={`/env/${envId}/containers`} icon={<BoxIcon />}>
                Containers
              </NavLink>
              <NavLink href={`/env/${envId}/stacks`} icon={<LayersIcon />}>
                Stacks
              </NavLink>
            </div>
          )}
          {envId && (
            <div className="flex flex-col gap-px">
              <span className="px-2 pb-1 text-xs text-muted-foreground">Resources</span>
              <NavLink href={`/env/${envId}/images`} icon={<PackageIcon />}>
                Images
              </NavLink>
              <NavLink href={`/env/${envId}/volumes`} icon={<DatabaseIcon />}>
                Volumes
              </NavLink>
              <NavLink href={`/env/${envId}/networks`} icon={<NetworkIcon />}>
                Networks
              </NavLink>
            </div>
          )}
          {((envId && (canPosture || canScans)) || canReadAudit) && (
            <div className="flex flex-col gap-px">
              <span className="px-2 pb-1 text-xs text-muted-foreground">Security</span>
              {envId && canPosture && <PostureLink envId={envId} />}
              {envId && canScans && <VulnerabilitiesLink envId={envId} />}
              {canReadAudit && (
                <NavLink href="/audit" icon={<ScrollTextIcon />}>
                  Audit log
                </NavLink>
              )}
            </div>
          )}
          {/* Always shown: everyone signed in reads policies. */}
          <div className="flex flex-col gap-px">
            <span className="px-2 pb-1 text-xs text-muted-foreground">Settings</span>
            <NavLink href="/settings/policies" icon={<ShieldCheckIcon />}>
              Policies
            </NavLink>
            {canManageEnvironments && (
              <NavLink href="/settings/environments" icon={<ServerIcon />}>
                Environments
              </NavLink>
            )}
            {canReadScanner && (
              <NavLink href="/settings/scanner" icon={<ScanSearchIcon />}>
                Scanner
              </NavLink>
            )}
            {canReadUsers && (
              <NavLink href="/settings/users" icon={<UsersIcon />}>
                Users
              </NavLink>
            )}
            {canManageNotifications && <NotificationsLink />}
          </div>
        </m.nav>
      </NavIndicatorScope>
    </MotionLayoutProvider>
  );
}
