"use client";

import { useQuery } from "@tanstack/react-query";
import { BoxIcon, DatabaseIcon, LayersIcon, LayoutGridIcon, NetworkIcon, PackageIcon, ScrollTextIcon, ServerIcon, ShieldIcon } from "lucide-react";
import { useParams } from "next/navigation";
import { useCan } from "@/lib/permissions";
import { postureQuery } from "@/lib/posture";
import { NavLink } from "./nav-link";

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

export function SidebarNav({
  canManageEnvironments,
  canReadAudit,
  fallbackEnvId,
}: {
  canManageEnvironments: boolean;
  canReadAudit: boolean;
  fallbackEnvId?: string;
}) {
  const params = useParams<{ envId?: string }>();
  const envId = params.envId ?? fallbackEnvId;
  const canPosture = useCan("posture:read", envId ?? null);
  return (
    <nav aria-label="Main" className="flex flex-col gap-4 px-2">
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
      {((envId && canPosture) || canReadAudit) && (
        <div className="flex flex-col gap-px">
          <span className="px-2 pb-1 text-xs text-muted-foreground">Security</span>
          {envId && canPosture && <PostureLink envId={envId} />}
          {canReadAudit && (
            <NavLink href="/audit" icon={<ScrollTextIcon />}>
              Audit log
            </NavLink>
          )}
        </div>
      )}
      {canManageEnvironments && (
        <div className="flex flex-col gap-px">
          <span className="px-2 pb-1 text-xs text-muted-foreground">Settings</span>
          <NavLink href="/settings/environments" icon={<ServerIcon />}>
            Environments
          </NavLink>
        </div>
      )}
    </nav>
  );
}
