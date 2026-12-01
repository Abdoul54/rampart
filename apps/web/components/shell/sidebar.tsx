import type { Me } from "@bulkhead/shared";
import { LayoutGridIcon } from "lucide-react";
import { Logo } from "@/components/brand/logo";
import { NavLink } from "./nav-link";
import { SessionWatch } from "./session-watch";
import { UserMenu } from "./user-menu";

export function Sidebar({ me }: { me: Me }) {
  return (
    <aside className="flex w-56 shrink-0 flex-col">
      <div className="flex h-[60px] items-center px-4">
        <Logo />
      </div>
      <nav aria-label="Main" className="flex flex-col gap-px px-2">
        <NavLink href="/" icon={<LayoutGridIcon />}>
          Overview
        </NavLink>
      </nav>
      <div className="mt-auto p-2">
        <UserMenu me={me} />
      </div>
      <SessionWatch />
    </aside>
  );
}
