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
import { SelectButton } from "@/components/bulk/bar";
import { EmptyState } from "@/components/empty-state";
import { type NarrowColumns, ResourceTable, resourceColumns } from "@/components/resources/resource-table";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { dashboardKeys } from "@/lib/dashboard";
import { useCan } from "@/lib/permissions";
import { useSelection } from "@/lib/selection";
import { REQUIRE_2FA_LABEL, STATUS_LABEL, settingsQuery, userApi, userKeys, usersQuery } from "@/lib/users";
import { DisableBar } from "./disable-bar";
import { InviteDialog } from "./invite-dialog";

const GROUPS = ["Invited", "Active", "Disabled"] as const;
const groupOf = (u: UserSummary) => (u.status === "active" ? "Active" : u.status === "disabled" ? "Disabled" : "Invited");

export function StatusLabel({ status }: { status: UserStatus }) {
  const tone = status === "active" ? "bg-status-running" : status === "invited" ? "bg-status-restarting" : "bg-status-exited";
  return (
    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden="true" className={`size-1.5 rounded-full ${tone}`} />
      {STATUS_LABEL[status]}
    </span>
  );
}

const col = resourceColumns<UserSummary>();
const columns = col.columns([
  col.accessor("name", {
    header: "Name",
    sortFn: "alphanumeric",
    cell: (info) => (
      // A link of its own: Tab reaches it, and it opens in a new tab like any other.
      <Link
        href={`/settings/users/${info.row.original.id}`}
        onClick={(e) => e.stopPropagation()}
        className="truncate rounded-sm text-foreground underline-offset-4 outline-none hover:underline hover:decoration-primary focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {info.getValue()}
      </Link>
    ),
  }),
  col.accessor("email", {
    header: "Email",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor((u) => grantsSummary(u.grants), {
    id: "roles",
    header: "Roles",
    sortFn: "alphanumeric",
    cell: (info) => <span className="truncate text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor((u) => (u.twoFactorEnabled ? "2FA on" : "No 2FA"), {
    id: "twoFactor",
    header: "2FA",
    sortFn: "alphanumeric",
    cell: (info) => <span className="text-xs text-muted-foreground">{info.getValue()}</span>,
  }),
  col.accessor((u) => u.lastActiveAt ?? "", {
    id: "lastActive",
    header: "Last active",
    sortFn: "alphanumeric",
    cell: (info) => (
      <span className="text-xs text-muted-foreground">
        <RelativeTime iso={info.row.original.lastActiveAt} fallback="Never active" />
      </span>
    ),
  }),
  col.accessor("status", {
    header: "Status",
    sortFn: "alphanumeric",
    cell: (info) => <StatusLabel status={info.getValue()} />,
  }),
]);

const GRID = "grid-cols-[minmax(9rem,1fr)_minmax(12rem,1.3fr)_minmax(10rem,1.5fr)_4.5rem_7rem_7.5rem]";
/** Phone (below md): what tells rows apart; the detail has the rest. */
const NARROW: NarrowColumns = { keep: ["name", "roles", "status"], grid: "max-md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_5rem]" };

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
  const picked = useSelection();
  const selection = canManage ? picked : undefined;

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
      {selection && (
        <div className="flex items-center border-b border-border px-4 py-2 md:hidden">
          <SelectButton selection={selection} />
        </div>
      )}
      <ResourceTable
        label="Users"
        columns={columns}
        data={users}
        grid={GRID}
        narrow={NARROW}
        getRowId={(u) => u.id}
        groupOf={groupOf}
        groups={GROUPS}
        onOpen={(u) => router.push(`/settings/users/${u.id}`)}
        initialSorting={[{ id: "name", desc: false }]}
        selection={selection}
        nameOf={(u) => u.email}
        bar={selection && <DisableBar selection={selection} users={users} />}
        empty={<EmptyState title="No users" description="People who can log in to Rampart show up here, with their roles." action={canManage ? { label: "Invite someone", onClick: () => setInviting(true) } : undefined} />}
      />
      <InviteDialog open={inviting} onOpenChange={setInviting} onInvited={() => void queryClient.invalidateQueries({ queryKey: userKeys.all })} />
    </>
  );
}
