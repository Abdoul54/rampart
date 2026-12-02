"use client";

import { BoxIcon, DatabaseIcon, LayersIcon, LayoutGridIcon, NetworkIcon, PackageIcon, ScrollTextIcon, ServerIcon } from "lucide-react";
import { useParams } from "next/navigation";
import { NavLink } from "./nav-link";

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
      {canReadAudit && (
        <div className="flex flex-col gap-px">
          <span className="px-2 pb-1 text-xs text-muted-foreground">Security</span>
          <NavLink href="/audit" icon={<ScrollTextIcon />}>
            Audit log
          </NavLink>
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
