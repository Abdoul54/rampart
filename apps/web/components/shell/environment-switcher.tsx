"use client";

import type { EnvironmentView } from "@rampart/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { CheckIcon, ChevronsUpDownIcon, SettingsIcon } from "lucide-react";
import { useParams, usePathname, useRouter } from "next/navigation";
import { StatusDot } from "@/components/environments/status";
import { environmentsQuery, STATUS_LABEL } from "@/lib/environments";

export function EnvironmentSwitcher({
  initial,
  canManage,
  fallbackEnvId,
}: {
  initial: EnvironmentView[];
  canManage: boolean;
  fallbackEnvId?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { envId } = useParams<{ envId?: string }>();
  const { data: environments } = useQuery({ ...environmentsQuery(), initialData: initial });
  const current = environments.find((e) => e.id === (envId ?? fallbackEnvId));

  function open(id: string) {
    // Keep the current section when switching (e.g. /env/a/containers -> /env/b/containers).
    const target = envId && pathname.startsWith(`/env/${envId}`)
      ? pathname.replace(`/env/${envId}`, `/env/${id}`)
      : `/env/${id}`;
    router.push(target);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Switch environment"
        className="flex h-9 w-full items-center gap-2 rounded-md border border-border bg-panel px-2.5 touch:h-11 text-left text-sm outline-none transition-colors hover:bg-group-header focus-visible:ring-2 focus-visible:ring-ring/50 data-popup-open:bg-group-header"
      >
        {current ? (
          <>
            <StatusDot status={current.status} />
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{current.name}</span>
            <span className="sr-only">{STATUS_LABEL[current.status]}</span>
          </>
        ) : (
          <span className="flex-1 truncate text-muted-foreground">Select environment</span>
        )}
        <ChevronsUpDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--anchor-width) min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Environments</DropdownMenuLabel>
          {environments.length === 0 && (
            <DropdownMenuItem disabled>No environments</DropdownMenuItem>
          )}
          {environments.map((env) => (
            <DropdownMenuItem key={env.id} onClick={() => open(env.id)}>
              <StatusDot status={env.status} />
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{env.name}</span>
              <span className="text-xs text-muted-foreground">{STATUS_LABEL[env.status]}</span>
              {env.id === current?.id && <CheckIcon aria-label="Current" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {canManage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => router.push("/settings/environments")}>
                <SettingsIcon />
                Manage environments
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
