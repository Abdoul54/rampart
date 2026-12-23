"use client";

import {
  CHANNEL_TYPE_LABELS,
  CHANNEL_TYPES,
  MAX_PRIVATE_HOSTS,
  type NotificationChannelView,
  type NotificationSettingsView,
  privateHostEntrySchema,
} from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@rampart/ui/components/empty";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EllipsisIcon, PlayIcon, PlusIcon, PowerIcon, SendIcon, Trash2Icon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { ApiRequestError } from "@/lib/api/errors";
import { channelsQuery, notificationApi, notificationKeys, notificationSettingsQuery } from "@/lib/notifications";
import { reportError } from "@/lib/report-error";
import { ChannelStateLabel, type ChannelState, channelState, DeliveryStatusLabel, Section } from "./parts";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ErrorText } from "@rampart/ui/components/notice-text";

const GRID = "grid-cols-[minmax(10rem,1.2fr)_7rem_minmax(10rem,1.4fr)_5rem_9rem_5rem_2rem]";
/** Phone (below md): name, state and the menu; the channel page has the rest. */
const NARROW =
  "max-md:grid-cols-[minmax(0,1fr)_5rem_2.75rem] max-md:[&>:nth-child(2)]:hidden max-md:[&>:nth-child(3)]:hidden max-md:[&>:nth-child(4)]:hidden max-md:[&>:nth-child(5)]:hidden";
const GROUPS: { state: ChannelState; label: string }[] = [
  { state: "paused", label: "Paused" },
  { state: "active", label: "Active" },
  { state: "disabled", label: "Off" },
];

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** "Add channel" menu: one entry per channel type. */
export function AddChannelMenu({ size = "sm" }: { size?: "sm" | "default" }) {
  const router = useRouter();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size={size} />}>
        <PlusIcon data-icon="inline-start" />
        Add channel
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {CHANNEL_TYPES.map((t) => (
          <DropdownMenuItem key={t} onClick={() => router.push(`/settings/notifications/new?type=${t}`)}>
            {CHANNEL_TYPE_LABELS[t]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Messages carry links only when BETTER_AUTH_URL is set. */
export function PublicUrlNotice({ settings }: { settings: NotificationSettingsView | undefined }) {
  if (!settings || settings.publicUrl) return null;
  return (
    <div role="status" className="flex min-h-9 items-center border-b border-row-divider px-4 py-2 text-xs text-foreground">
      Messages link back to Rampart only when BETTER_AUTH_URL is set to its public address. It isn&apos;t set, so messages are sent without links.
    </div>
  );
}

/** Settings → Notifications: channels grouped by state, then outbound request settings. */
export function NotificationsSettings() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: channels, isPending } = useQuery(channelsQuery());
  const { data: settings } = useQuery(notificationSettingsQuery());
  const [deleting, setDeleting] = useState<NotificationChannelView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: notificationKeys.all });
  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    try {
      await action();
    } catch (e) {
      reportError("That didn't work", e, errorText(e, "") || undefined);
    } finally {
      setBusy(null);
      void refresh();
    }
  }

  async function sendTest(c: NotificationChannelView) {
    await run(c.id, async () => {
      const { ok, delivery } = await notificationApi.test(c.id);
      if (ok) toast.add({ type: "success", title: `Test sent to ${c.name}` });
      else toast.add({ type: "error", title: `Test to ${c.name} failed`, description: delivery.error ?? undefined });
    });
  }

  const paused = (channels ?? []).filter((c) => c.paused).length;

  return (
    <>
      <PageHeader title="Notifications">{channels && channels.length > 0 && <AddChannelMenu />}</PageHeader>

      <div className="flex-1 overflow-y-auto">
        <PublicUrlNotice settings={settings} />
        {paused > 0 && (
          <div role="status" className="flex min-h-9 items-center border-b border-row-divider px-4 py-2 text-xs text-foreground">
            {paused === 1 ? "1 channel is" : `${paused} channels are`} paused after repeated failed deliveries. Open it to see why, then Resume.
          </div>
        )}

        {isPending || !channels ? (
          <SkeletonRows label="Loading notification channels" rows={3} columns={4} />
        ) : channels.length === 0 ? (
          <Empty className="border-b border-border py-10">
            <EmptyHeader>
              <EmptyTitle>No channels yet</EmptyTitle>
              <EmptyDescription>
                Send new findings, blocked deploys, offline environments and account changes to a webhook, Slack, Discord, ntfy, Gotify, Telegram or email.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <AddChannelMenu size="default" />
            </EmptyContent>
          </Empty>
        ) : (
          <div role="grid" aria-label="Notification channels">
            <div role="row" className={cn("grid h-8 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground", GRID, NARROW)}>
              <div role="columnheader">Name</div>
              <div role="columnheader">Type</div>
              <div role="columnheader">Sends to</div>
              <div role="columnheader">Events</div>
              <div role="columnheader">Last delivery</div>
              <div role="columnheader">State</div>
              <div role="columnheader">
                <span className="sr-only">Actions</span>
              </div>
            </div>
            {GROUPS.map(({ state, label }) => {
              const rows = channels.filter((c) => channelState(c) === state);
              if (!rows.length) return null;
              return (
                <div key={state} role="rowgroup" aria-label={label}>
                  <div role="row" className="flex h-8 items-center gap-2 bg-group-header px-4 text-xs font-medium text-muted-foreground">
                    <span role="rowheader">{label}</span>
                    <span className="tabular-nums">{rows.length}</span>
                  </div>
                  {rows.map((c) => (
                    <div key={c.id} role="row" className={cn("grid h-10 touch:h-11 items-center gap-3 border-b border-row-divider px-4 text-sm", GRID, NARROW)}>
                      <div role="gridcell" className="min-w-0">
                        <Link href={`/settings/notifications/${c.id}`} className="block truncate text-foreground underline-offset-2 hover:underline">
                          {c.name}
                        </Link>
                      </div>
                      <div role="gridcell" className="truncate text-xs text-muted-foreground">
                        {CHANNEL_TYPE_LABELS[c.type]}
                      </div>
                      <div role="gridcell" className="truncate font-mono text-xs text-muted-foreground" title={c.target}>
                        {c.target}
                      </div>
                      <div role="gridcell" className="text-xs text-muted-foreground tabular-nums">
                        {c.events.length || "none"}
                      </div>
                      <div role="gridcell" className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                        {c.lastDelivery ? (
                          <>
                            <DeliveryStatusLabel status={c.lastDelivery.status} />
                            <RelativeTime iso={c.lastDelivery.at} />
                          </>
                        ) : (
                          "never"
                        )}
                      </div>
                      <div role="gridcell">
                        <ChannelStateLabel channel={c} />
                      </div>
                      <div role="gridcell">
                        <DropdownMenu>
                          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${c.name}`} disabled={busy === c.id} />}>
                            {busy === c.id ? <Spinner /> : <EllipsisIcon />}
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuItem onClick={() => void sendTest(c)}>
                              <SendIcon />
                              Send test
                            </DropdownMenuItem>
                            {c.paused && (
                              <DropdownMenuItem onClick={() => void run(c.id, async () => toast.add({ type: "success", title: `${(await notificationApi.resume(c.id)).name} resumed` }))}>
                                <PlayIcon />
                                Resume
                              </DropdownMenuItem>
                            )}
                            {!c.paused && (
                              <DropdownMenuItem onClick={() => void run(c.id, () => notificationApi.update(c.id, { enabled: !c.enabled }))}>
                                <PowerIcon />
                                {c.enabled ? "Turn off" : "Turn on"}
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem onClick={() => router.push(`/settings/notifications/${c.id}`)}>Edit</DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" onClick={() => setDeleting(c)}>
                              <Trash2Icon />
                              Delete…
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        )}

        {settings && <OutboundSettings settings={settings} />}
      </div>

      {deleting && (
        <DeleteChannelDialog
          channel={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            void refresh();
          }}
        />
      )}
    </>
  );
}

export function DeleteChannelDialog({ channel, onClose, onDeleted }: { channel: NotificationChannelView; onClose: () => void; onDeleted: () => void }) {
  return (
    <ConfirmDestructiveDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Delete ${channel.name}?`}
      description="The channel, its credentials and its delivery log are deleted, and queued messages are dropped. The audit log keeps its history."
      confirmName={channel.name}
      actionLabel="Delete channel"
      onConfirm={async (typed) => {
        await notificationApi.remove(channel.id, typed);
        toast.add({ type: "success", title: `${channel.name} deleted` });
        onDeleted();
      }}
    />
  );
}

/**
 * Where notifications may be sent. Private, loopback, link-local and cloud
 * metadata addresses are refused; the list opens private hosts (self-hosted
 * ntfy or Gotify on the LAN). Docker endpoints and Rampart's own addresses
 * stay blocked whatever it says.
 */
function OutboundSettings({ settings }: { settings: NotificationSettingsView }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function save(next: string[]) {
    setPending(true);
    setError(null);
    try {
      queryClient.setQueryData(notificationKeys.settings(), await notificationApi.updateSettings(next));
      return true;
    } catch (e) {
      setError(e instanceof ApiRequestError && e.issues?.length ? (e.issues[0]?.message ?? e.message) : errorText(e, "Couldn't save"));
      return false;
    } finally {
      setPending(false);
    }
  }

  async function add(event: React.FormEvent) {
    event.preventDefault();
    const parsed = privateHostEntrySchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid");
      return;
    }
    if (settings.privateHosts.includes(parsed.data)) {
      setDraft("");
      return;
    }
    if (await save([...settings.privateHosts, parsed.data])) {
      setDraft("");
      toast.add({ type: "success", title: `${parsed.data} allowed` });
    }
  }

  return (
    <>
      <Section title="Private hosts">
        <p className="px-4 py-3 text-xs text-muted-foreground">
          Notifications go to public addresses only: private, loopback, link-local and cloud metadata addresses are refused, after DNS and on every redirect. Add a
          private host name, IP or range (10.0.0.0/8) here to reach a self-hosted ntfy, Gotify, SMTP server or webhook on your network. Loopback, link-local and metadata
          addresses can&apos;t be opened.
        </p>
        <ul aria-label="Allowed private hosts">
          {settings.privateHosts.map((h) => (
            <li key={h} className="flex h-10 touch:h-11 items-center justify-between gap-4 border-t border-row-divider px-4">
              <span className="truncate font-mono text-xs text-foreground">{h}</span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${h}`}
                disabled={pending}
                onClick={() => void save(settings.privateHosts.filter((x) => x !== h))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
        <form onSubmit={(e) => void add(e)} className="flex items-start gap-2 border-t border-row-divider px-4 py-2">
          <div className="flex w-80 flex-col gap-1">
            <Input
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              placeholder="ntfy.lan or 192.168.1.0/24"
              aria-label="Private host, IP or range"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "private-host-error" : undefined}
              className="h-8 font-mono text-xs"
              disabled={pending || settings.privateHosts.length >= MAX_PRIVATE_HOSTS}
            />
            {error && (
              <ErrorText id="private-host-error" className="text-xs">
                {error}
              </ErrorText>
            )}
          </div>
          <Button type="submit" variant="secondary" size="sm" className="mt-0.5" disabled={pending || !draft.trim()}>
            Allow
          </Button>
        </form>
      </Section>
      <Section title="Always blocked">
        <p className="px-4 py-3 text-xs text-muted-foreground">
          Docker endpoints Rampart talks to and Rampart&apos;s own addresses. Never reachable from a notification, whatever the private hosts list says.
        </p>
        <ul aria-label="Always blocked">
          {settings.alwaysBlocked.map((b) => (
            <li key={b} className="flex h-10 touch:h-11 items-center border-t border-row-divider px-4 font-mono text-xs text-muted-foreground">
              <span className="truncate">{b}</span>
            </li>
          ))}
          {settings.alwaysBlocked.length === 0 && <li className="border-t border-row-divider px-4 py-3 text-xs text-muted-foreground">None resolved yet.</li>}
        </ul>
      </Section>
    </>
  );
}
