"use client";

import { grantsSummary, REQUIRE_2FA, type Require2fa, type Settings, type UserStatus, type UserSummary } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UserPlusIcon } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { dashboardKeys } from "@/lib/dashboard";
import { useCan } from "@/lib/permissions";
import { REQUIRE_2FA_LABEL, STATUS_LABEL, settingsQuery, userApi, userKeys, usersQuery } from "@/lib/users";
import { InviteDialog } from "./invite-dialog";

const GROUPS: { title: string; statuses: UserStatus[] }[] = [
  { title: "Invited", statuses: ["invited", "invite_expired"] },
  { title: "Active", statuses: ["active"] },
  { title: "Disabled", statuses: ["disabled"] },
];

export function StatusLabel({ status }: { status: UserStatus }) {
  const tone = status === "active" ? "bg-status-running" : status === "invited" ? "bg-status-restarting" : "bg-status-exited";
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden="true" className={`size-1.5 rounded-full ${tone}`} />
      {STATUS_LABEL[status]}
    </span>
  );
}

const REQUIRE_2FA_ITEMS = REQUIRE_2FA.map((value) => ({ value, label: REQUIRE_2FA_LABEL[value] }));
/** What the change means for people, said once it's saved. */
const REQUIRE_2FA_SAVED: Record<Require2fa, string> = {
  off: "Nobody has to use it. Anyone who turned it on keeps it.",
  admins: "Admins without it have 72 hours to set it up.",
  everyone: "Anyone without it has 72 hours to set it up.",
};

function Require2faSetting({ initial }: { initial: Settings }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const { data: settings } = useQuery({ ...settingsQuery(), initialData: initial });
  const [pending, setPending] = useState(false);
  const current = settings["security.require_2fa"];
  async function change(next: Require2fa) {
    if (next === current) return;
    setPending(true);
    try {
      queryClient.setQueryData(userKeys.settings, await userApi.updateSettings({ "security.require_2fa": next }));
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.onboarding });
      toast.add({ type: "success", title: `Require 2FA: ${REQUIRE_2FA_LABEL[next].toLowerCase()}`, description: REQUIRE_2FA_SAVED[next] });
      router.refresh();
    } catch (e) {
      toast.add({ type: "error", title: "Couldn't save the setting", description: e instanceof Error ? e.message : undefined });
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex items-center gap-2">
      <span id="require-2fa-label" className="text-xs text-muted-foreground">Require 2FA</span>
      <Select items={REQUIRE_2FA_ITEMS} value={current} disabled={pending} onValueChange={(v) => void change(v as Require2fa)}>
        <SelectTrigger size="sm" className="w-32" aria-labelledby="require-2fa-label">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {REQUIRE_2FA_ITEMS.map((i) => (
            <SelectItem key={i.value} value={i.value}>
              {i.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function UsersList({ initial, settings }: { initial: UserSummary[]; settings: Settings }) {
  const queryClient = useQueryClient();
  const params = useSearchParams();
  const router = useRouter();
  const canManage = useCan("users:manage");
  const { data: users } = useQuery({ ...usersQuery(), initialData: initial });
  const [inviting, setInviting] = useState(false);

  // ?invite=1 (⌘K "Invite user", the checklist): open the dialog once.
  useEffect(() => {
    if (params.get("invite") === "1" && canManage) {
      setInviting(true);
      router.replace("/settings/users");
    }
  }, [params, canManage, router]);

  // "i" opens the invite dialog (not while typing).
  useEffect(() => {
    if (!canManage) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.key !== "i" || e.metaKey || e.ctrlKey || e.altKey || target?.closest("input, textarea, [contenteditable], [role=dialog]")) return;
      e.preventDefault();
      setInviting(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canManage]);

  return (
    <>
      <PageHeader title="Users">
        {canManage && <Require2faSetting initial={settings} />}
        {canManage && (
          <Button size="sm" onClick={() => setInviting(true)} title="Invite (I)">
            <UserPlusIcon data-icon="inline-start" />
            Invite
          </Button>
        )}
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        {GROUPS.map((group) => {
          const rows = users.filter((u) => group.statuses.includes(u.status));
          if (!rows.length) return null;
          return (
            <section key={group.title} aria-label={group.title}>
              <h2 className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
                {group.title}
                <span className="font-normal">{rows.length}</span>
              </h2>
              <ul>
                {rows.map((u) => (
                  <li key={u.id} className="border-b border-border">
                    <Link href={`/settings/users/${u.id}`} className="flex h-10 touch:h-11 items-center gap-4 px-4 text-sm hover:bg-group-header/60 focus-visible:bg-group-header focus-visible:outline-none">
                      <span className="w-40 shrink-0 truncate text-foreground">{u.name}</span>
                      <span className="w-56 shrink-0 truncate text-xs text-muted-foreground">{u.email}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{grantsSummary(u.grants)}</span>
                      <span className="w-20 shrink-0 text-xs text-muted-foreground">{u.twoFactorEnabled ? "2FA on" : "No 2FA"}</span>
                      <span className="w-28 shrink-0 text-xs text-muted-foreground">
                        <RelativeTime iso={u.lastActiveAt} fallback="Never active" />
                      </span>
                      <span className="w-28 shrink-0">
                        <StatusLabel status={u.status} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      <InviteDialog open={inviting} onOpenChange={setInviting} onInvited={() => void queryClient.invalidateQueries({ queryKey: userKeys.all })} />
    </>
  );
}
