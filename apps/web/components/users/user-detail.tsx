"use client";

import { type CreatedLink, type Grant, type GrantInput, type Permission, type SessionView, type UserDetail } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeftIcon, PlusIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { useCan, useMe } from "@/lib/permissions";
import { userApi, userKeys, userQuery, userSessionsQuery } from "@/lib/users";
import { reportError } from "@/lib/report-error";
import { CopyLink } from "./copy-link";
import { GrantFields } from "./grant-fields";
import { SessionsTable } from "./sessions-table";
import { StatusLabel } from "./users-list";

type Confirm = "disable" | "reset2fa" | null;

const PERMISSION_GROUPS: { label: string; prefix: string }[] = [
  { label: "Containers", prefix: "containers:" },
  { label: "Stacks", prefix: "stacks:" },
  { label: "Resources", prefix: "resources:" },
  { label: "Images", prefix: "images:" },
  { label: "Posture", prefix: "posture:" },
  { label: "Scans", prefix: "scans:" },
];

function verbs(perms: Permission[], prefix: string): string {
  const list = perms.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
  return list.length ? list.join(", ") : "—";
}

function Section({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section aria-label={title} className="border-b border-border">
      <div className="flex h-8 items-center justify-between bg-group-header px-4">
        <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function UserDetailView({ initial }: { initial: UserDetail }) {
  const queryClient = useQueryClient();
  const me = useMe();
  const canManage = useCan("users:manage");
  const { data: user } = useQuery({ ...userQuery(initial.id), initialData: initial });
  const { data: sessions = [] } = useQuery(userSessionsQuery(initial.id));
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [link, setLink] = useState<CreatedLink | null>(null);
  const [adding, setAdding] = useState<GrantInput | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: userKeys.all });
  async function run(key: string, action: () => Promise<unknown>, success?: string) {
    setBusy(key);
    try {
      await action();
      if (success) toast.add({ type: "success", title: success });
      await refresh();
    } catch (e) {
      reportError("That didn't work", e);
    } finally {
      setBusy(null);
    }
  }

  const self = user.id === me.user.id;
  const linkLabel = user.status === "active" ? "Reset password link" : "New invite link";

  return (
    <>
      <PageHeader title={user.name}>
        {canManage && user.status !== "disabled" && (
          <Button size="sm" variant="secondary" disabled={busy === "link"} onClick={() => void run("link", async () => setLink(await userApi.createLink(user.id)))}>
            {linkLabel}
          </Button>
        )}
        {canManage && user.twoFactor.enabled && (
          <Button size="sm" variant="secondary" onClick={() => setConfirm("reset2fa")}>
            Reset 2FA
          </Button>
        )}
        {canManage &&
          (user.status === "disabled" ? (
            <Button size="sm" variant="secondary" disabled={busy === "enable"} onClick={() => void run("enable", () => userApi.enable(user.id), `${user.name} can log in again`)}>
              Enable
            </Button>
          ) : (
            <Button size="sm" variant="destructive" onClick={() => setConfirm("disable")}>
              Disable
            </Button>
          ))}
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="flex min-h-10 touch:min-h-11 flex-wrap items-center gap-x-6 gap-y-1 border-b border-row-divider px-4 text-xs text-muted-foreground max-md:gap-x-4 max-md:pb-2">
          <Link href="/settings/users" className="inline-flex touch:min-h-11 items-center gap-1 hover:text-foreground">
            <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
            Users
          </Link>
          <span>{user.email}</span>
          <StatusLabel status={user.status} />
          <span>
            {user.twoFactor.enabled ? "2FA on" : user.twoFactor.required ? (user.twoFactor.blocked ? "2FA required: blocked until set up" : "2FA required, not set up") : "No 2FA"}
          </span>
          <span>
            Last active <RelativeTime iso={user.lastActiveAt} />
          </span>
          {user.pendingLink && (
            <span>
              {user.pendingLink.kind === "invite" ? "Invite" : "Reset link"} expires <RelativeTime iso={user.pendingLink.expiresAt} />
            </span>
          )}
          {user.disabledAt && (
            <span>
              Disabled <RelativeTime iso={user.disabledAt} />
              {user.disabledBy ? ` by ${user.disabledBy.name}` : ""}
            </span>
          )}
        </div>

        <Section
          title="Access"
          actions={
            canManage && !adding ? (
              <Button variant="ghost" size="xs" onClick={() => setAdding({ role: "viewer", environmentId: null })}>
                <PlusIcon data-icon="inline-start" />
                Add
              </Button>
            ) : null
          }
        >
          {user.grantsDetail.length === 0 && !adding && <p className="px-4 py-3 text-sm text-muted-foreground">No access: this user sees nothing.</p>}
          <ul>
            {user.grantsDetail.map((g: Grant, i) => (
              <li key={g.id} className="flex min-h-10 touch:min-h-11 items-center gap-2 border-b border-row-divider px-4 last:border-b-0 max-md:flex-wrap max-md:py-2">
                <GrantFields
                  label={`Grant ${i + 1}`}
                  value={{ role: g.role, environmentId: g.environmentId }}
                  environmentName={g.environmentName}
                  disabled={!canManage || busy === g.id}
                  onChange={(next) => void run(g.id, () => userApi.updateGrant(user.id, g.id, next), "Access updated")}
                />
                <span className="w-40 shrink-0 truncate text-right text-xs text-muted-foreground max-md:w-auto max-md:flex-1 max-md:text-left">{g.createdBy ? `by ${g.createdBy.name}` : "at setup"}</span>
                {canManage && (
                  <Button variant="ghost" size="icon-sm" aria-label={`Remove grant ${i + 1}`} disabled={busy === g.id} onClick={() => void run(g.id, () => userApi.removeGrant(user.id, g.id), "Access removed")}>
                    <XIcon />
                  </Button>
                )}
              </li>
            ))}
            {adding && (
              <li className="flex min-h-10 touch:min-h-11 items-center gap-2 px-4 max-md:flex-wrap max-md:py-2">
                <GrantFields label="New grant" value={adding} onChange={setAdding} />
                <Button size="sm" disabled={busy === "add"} onClick={() => void run("add", async () => {
                  await userApi.addGrant(user.id, adding);
                  setAdding(null);
                }, "Access added")}>
                  Add
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setAdding(null)}>
                  Cancel
                </Button>
              </li>
            )}
          </ul>
          {self && canManage && <p className="px-4 pb-3 text-xs text-muted-foreground">Changing your own access takes effect immediately. The last enabled admin can&apos;t be removed.</p>}
        </Section>

        <Section title="Effective permissions">
          {/* Phones: one block per environment; seven columns don't fit. */}
          <div className="md:hidden">
            {user.effective.length === 0 && <p className="px-4 py-3 text-sm text-muted-foreground">No access to any environment.</p>}
            {user.effective.map((e) => (
              <dl key={e.environmentId} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-row-divider px-4 py-3 text-xs last:border-b-0">
                <dt className="sr-only">Environment</dt>
                <dd className="col-span-2 font-mono text-foreground">{e.environmentName}</dd>
                {PERMISSION_GROUPS.map((g) => (
                  <Fragment key={g.prefix}>
                    <dt className="text-muted-foreground">{g.label}</dt>
                    <dd className="text-foreground">{verbs(e.permissions, g.prefix)}</dd>
                  </Fragment>
                ))}
              </dl>
            ))}
          </div>
          <table className="w-full text-sm max-md:hidden">
            <thead>
              <tr className="h-8 text-left text-xs text-muted-foreground">
                <th className="px-4 font-medium">Environment</th>
                {PERMISSION_GROUPS.map((g) => (
                  <th key={g.prefix} className="px-4 font-medium">
                    {g.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {user.effective.length === 0 ? (
                <tr>
                  <td colSpan={PERMISSION_GROUPS.length + 1} className="px-4 py-3 text-sm text-muted-foreground">
                    No access to any environment.
                  </td>
                </tr>
              ) : (
                user.effective.map((e) => (
                  <tr key={e.environmentId} className="h-10 border-t border-border">
                    <td className="px-4 font-mono text-xs">{e.environmentName}</td>
                    {PERMISSION_GROUPS.map((g) => (
                      <td key={g.prefix} className="px-4 text-xs text-muted-foreground">
                        {verbs(e.permissions, g.prefix)}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
          {user.globalPermissions.some((p) => p === "users:manage" || p === "audit:read" || p === "environments:manage") && (
            <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
              Also: {user.globalPermissions.filter((p) => ["users:read", "users:manage", "audit:read", "environments:manage"].includes(p)).join(", ")}
            </p>
          )}
        </Section>

        <Section
          title="Sessions"
          actions={
            canManage && sessions.length > 0 ? (
              <Button variant="ghost" size="xs" disabled={busy === "all"} onClick={() => void run("all", () => userApi.revokeSessions(user.id), "Signed out everywhere")}>
                Revoke all
              </Button>
            ) : null
          }
        >
          <SessionsTable
            sessions={sessions}
            busy={busy}
            onRevoke={(s: SessionView) => void run(s.id, () => userApi.revokeSession(user.id, s.id), "Session revoked")}
          />
        </Section>
      </div>

      <Dialog open={Boolean(link)} onOpenChange={(open) => !open && setLink(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{link?.kind === "invite" ? `Invite link for ${user.name}` : `Password reset link for ${user.name}`}</DialogTitle>
            <DialogDescription>
              {link?.kind === "invite" ? "Any earlier invite link stops working." : "Using it signs them out everywhere. Their current password keeps working until then."}
            </DialogDescription>
          </DialogHeader>
          {link && <CopyLink link={link} />}
          <DialogFooter>
            <Button onClick={() => setLink(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={confirm === "disable"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={`Disable ${user.name}?`}
        description="They are signed out everywhere, open terminals and log streams close, and unused invite or reset links stop working. Their audit history stays. You can enable them again later."
        confirmName={user.email}
        actionLabel="Disable user"
        onConfirm={async (typed) => {
          await userApi.disable(user.id, typed);
          await refresh();
        }}
      />
      <ConfirmDestructiveDialog
        open={confirm === "reset2fa"}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={`Reset two-factor authentication for ${user.name}?`}
        description="Removes their authenticator and backup codes and signs them out. They log in with their password only, and set up 2FA again if it's required."
        confirmName={user.email}
        actionLabel="Reset 2FA"
        onConfirm={async (typed) => {
          await userApi.resetTwoFactor(user.id, typed);
          await refresh();
        }}
      />
    </>
  );
}
