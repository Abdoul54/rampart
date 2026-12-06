import type { EnvironmentView, Me } from "@rampart/shared";
import Link from "next/link";
import { cookies } from "next/headers";
import { ENV_COOKIE } from "@/lib/environments";
import { Logo } from "@/components/brand/logo";
import { ActivityIsland } from "./activity-island";
import { EnvironmentSwitcher } from "./environment-switcher";
import { SearchButton } from "./search-button";
import { SessionWatch } from "./session-watch";
import { SidebarNav } from "./sidebar-nav";
import { UserMenu } from "./user-menu";

export async function Sidebar({ me, environments }: { me: Me; environments: EnvironmentView[] }) {
  const canManageEnvironments = me.permissions.includes("environments:manage");
  // Outside /env/:id (e.g. settings), keep showing the last environment, if still readable.
  const remembered = (await cookies()).get(ENV_COOKIE)?.value;
  const fallbackEnvId = environments.find((e) => e.id === remembered)?.id ?? environments[0]?.id;
  return (
    <aside className="flex w-56 shrink-0 flex-col">
      <div className="flex h-[52px] items-center px-4">
        <Link href="/" aria-label={environments.length >= 2 ? "Home: fleet" : "Home"} className="rounded-sm focus-visible:outline-1 focus-visible:outline-offset-4 focus-visible:outline-primary">
          <Logo />
        </Link>
      </div>
      <div className="flex flex-col gap-1.5 px-2 pb-3">
        <SearchButton />
        <EnvironmentSwitcher
          initial={environments}
          canManage={canManageEnvironments}
          {...(fallbackEnvId ? { fallbackEnvId } : {})}
        />
      </div>
      <SidebarNav
        canManageEnvironments={canManageEnvironments}
        canReadAudit={me.permissions.includes("audit:read")}
        canReadScanner={me.permissions.includes("scans:read")}
        canReadUsers={me.permissions.includes("users:read")}
        canManageNotifications={me.permissions.includes("notifications:manage")}
        {...(fallbackEnvId ? { fallbackEnvId } : {})}
      />
      <div className="mt-auto flex flex-col gap-1.5 p-2">
        <ActivityIsland {...(fallbackEnvId ? { fallbackEnvId } : {})} />
        <UserMenu me={me} />
      </div>
      <SessionWatch />
    </aside>
  );
}
