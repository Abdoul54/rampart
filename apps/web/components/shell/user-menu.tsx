"use client";

import { type Me, ROLE_DEFINITIONS } from "@rampart/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { ChevronsUpDownIcon, LogOutIcon, UserCogIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth-client";
import { leaveSafely } from "@/lib/unsaved";
import { useGo } from "@/lib/use-go";

function roleLabel(me: Me): string {
  const global = me.roles.filter((r) => r.environmentId === null).map((r) => r.role);
  for (const role of ["admin", "operator", "viewer"] as const) {
    if (global.includes(role)) return ROLE_DEFINITIONS[role].name;
  }
  return me.roles.length > 0 ? "Scoped access" : "No role";
}

export function UserMenu({ me }: { me: Me }) {
  const router = useRouter();
  const go = useGo();

  async function signOut() {
    await authClient.signOut();
    router.replace("/login");
    router.refresh();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="flex h-10 w-full items-center gap-2 rounded-md px-2 text-left outline-none touch:h-11 transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-group-header">
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-md bg-group-header text-xs font-medium text-foreground uppercase"
        >
          {me.user.name.slice(0, 1)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm text-foreground">{me.user.name}</span>
          <span className="truncate text-xs text-muted-foreground">{roleLabel(me)}</span>
        </span>
        <ChevronsUpDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-(--anchor-width) min-w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate font-normal">{me.user.email}</DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={() => go("/settings/account")}>
            <UserCogIcon />
            Account
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => leaveSafely(() => void signOut())}>
            <LogOutIcon />
            Log out
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
