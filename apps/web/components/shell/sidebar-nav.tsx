"use client";

import { BoxIcon, LayersIcon, LayoutGridIcon, ScrollTextIcon, ServerIcon } from "lucide-react";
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
