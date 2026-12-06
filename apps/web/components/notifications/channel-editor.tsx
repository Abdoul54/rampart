"use client";

import {
  CHANNEL_SECRETS,
  CHANNEL_TYPE_LABELS,
  type ChannelSecretState,
  type ChannelType,
  FINDING_SEVERITIES,
  type FindingSeverity,
  NOTIFICATION_EVENT_TYPES,
  NOTIFICATION_EVENTS,
  NOTIFICATION_GROUP_LABELS,
  NOTIFICATION_GROUPS,
  SEVERITY_RANK,
  type NotificationChannelView,
  type NotificationEventType,
  SMTP_SECURITY,
  type SmtpSecurity,
} from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rampart/ui/components/dropdown-menu";
import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@rampart/ui/components/select";
import { Spinner } from "@rampart/ui/components/spinner";
import { Textarea } from "@rampart/ui/components/textarea";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, ChevronLeftIcon, CopyIcon, EllipsisIcon, PlayIcon, SendIcon, Trash2Icon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { SeverityLabel } from "@/components/posture/parts";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { ApiRequestError } from "@/lib/api/errors";
import { channelQuery, DIGEST_CHOICES, notificationApi, notificationKeys, notificationSettingsQuery } from "@/lib/notifications";
import { SEVERITY_LABEL } from "@/lib/posture";
import { DeliveryLog } from "./delivery-log";
import { DeleteChannelDialog, PublicUrlNotice } from "./notifications-settings";
import { ChannelStateLabel, Section } from "./parts";

type Env = { id: string; name: string };
export type EditorMode = { kind: "new"; type: ChannelType } | { kind: "edit"; channel: NotificationChannelView };

type ConfigField = { key: string; label: string; placeholder?: string; description?: string; mono?: boolean; inputMode?: "numeric" };

/** Non-secret settings per type; email's security and recipients are drawn separately. */
const CONFIG_FIELDS: Record<ChannelType, ConfigField[]> = {
  webhook: [],
  slack: [],
  discord: [],
  ntfy: [{ key: "serverUrl", label: "Server", placeholder: "https://ntfy.sh", description: "ntfy.sh, or your own server.", mono: true }],
  gotify: [{ key: "serverUrl", label: "Server", placeholder: "https://gotify.example.com", mono: true }],
  telegram: [{ key: "chatId", label: "Chat", placeholder: "-1001234567890 or @channelname", description: "Add the bot to the chat first.", mono: true }],
  email: [
    { key: "host", label: "SMTP server", placeholder: "smtp.example.com", mono: true },
    { key: "port", label: "Port", placeholder: "587", inputMode: "numeric", mono: true },
    { key: "username", label: "User name", placeholder: "Optional" },
    { key: "from", label: "From", placeholder: "rampart@example.com" },
  ],
};

const SECRET_HELP: Record<string, string> = {
  "webhook.url": "Rampart POSTs a JSON body here for each message.",
  "webhook.signingSecret": "Leave empty to generate one. Receivers check the X-Rampart-Signature header with it.",
  "slack.webhookUrl": "From a Slack app's Incoming Webhooks: https://hooks.slack.com/services/…",
  "discord.webhookUrl": "Channel settings → Integrations → Webhooks: https://discord.com/api/webhooks/…",
  "ntfy.topic": "Anyone who knows a topic on a public server can read it: use a long, random one.",
  "ntfy.token": "Only for servers with access control.",
  "gotify.token": "An application token (Apps → Create application).",
  "telegram.botToken": "From @BotFather.",
  "email.password": "Leave empty for servers that accept mail without logging in.",
};

const SECURITY_LABEL: Record<SmtpSecurity, string> = { tls: "TLS (usually port 465)", starttls: "STARTTLS (usually port 587)", none: "None: private hosts only" };
const SECURITY_ITEMS = SMTP_SECURITY.map((s) => ({ value: s, label: SECURITY_LABEL[s] }));
const SEVERITY_ITEMS = [...FINDING_SEVERITIES].reverse().map((s) => ({ value: s, label: s === "low" ? "Low: everything" : `${SEVERITY_LABEL[s]} and above` }));
const DIGEST_ITEMS = DIGEST_CHOICES.map((c) => ({ value: String(c.value), label: c.label }));

/** Form values: what the API returns, as strings for the inputs. */
function configFromView(type: ChannelType, config: Record<string, unknown>): Record<string, string> {
  const s = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  switch (type) {
    case "ntfy":
      return { serverUrl: s(config.serverUrl ?? "https://ntfy.sh") };
    case "gotify":
      return { serverUrl: s(config.serverUrl) };
    case "telegram":
      return { chatId: s(config.chatId) };
    case "email":
      return {
        host: s(config.host),
        port: s(config.port ?? 587),
        security: s(config.security ?? "starttls"),
        username: s(config.username),
        from: s(config.from),
        to: Array.isArray(config.to) ? config.to.join(", ") : "",
      };
    default:
      return {};
  }
}

/** Form values to the API's config shape (the server validates). */
function configToApi(type: ChannelType, v: Record<string, string>): Record<string, unknown> {
  switch (type) {
    case "ntfy":
    case "gotify":
      return { serverUrl: v.serverUrl?.trim() ?? "" };
    case "telegram":
      return { chatId: v.chatId?.trim() ?? "" };
    case "email":
      return {
        host: v.host?.trim() ?? "",
        port: Number(v.port) || 0,
        security: v.security,
        ...(v.username?.trim() ? { username: v.username.trim() } : {}),
        from: v.from?.trim() ?? "",
        to: (v.to ?? "")
          .split(/[\s,;]+/)
          .map((x) => x.trim())
          .filter(Boolean),
      };
    default:
      return {};
  }
}

interface FormState {
  name: string;
  enabled: boolean;
  events: NotificationEventType[];
  environmentIds: string[] | null;
  minSeverity: FindingSeverity;
  digestMinutes: number;
  config: Record<string, string>;
}

function initialState(mode: EditorMode): FormState {
  if (mode.kind === "new") {
    return {
      name: CHANNEL_TYPE_LABELS[mode.type].replace(" (SMTP)", ""),
      enabled: true,
      events: [...NOTIFICATION_EVENT_TYPES],
      environmentIds: null,
      // Quiet by default: a first channel only gets critical and high events.
      minSeverity: "high",
      digestMinutes: 0,
      config: configFromView(mode.type, {}),
    };
  }
  const c = mode.channel;
  return {
    name: c.name,
    enabled: c.enabled,
    events: [...c.events],
    environmentIds: c.environmentIds ? [...c.environmentIds] : null,
    minSeverity: c.minSeverity,
    digestMinutes: c.digestMinutes,
    config: configFromView(c.type, c.config),
  };
}

const sameState = (a: FormState, b: FormState) => JSON.stringify(a) === JSON.stringify(b);

/**
 * One secret field. Write-only: a saved value shows only its last 4
 * characters; Replace types a new one, Clear (optional fields) removes it.
 * `value` undefined: keep; null: clear; string: set.
 */
function SecretInput({
  id,
  label,
  help,
  required,
  state,
  value,
  error,
  onChange,
}: {
  id: string;
  label: string;
  help: string | undefined;
  required: boolean;
  state: ChannelSecretState | undefined;
  value: string | null | undefined;
  error: string | undefined;
  onChange: (v: string | null | undefined) => void;
}) {
  const saved = state?.set === true;
  return (
    <Field data-invalid={Boolean(error)}>
      <FieldLabel htmlFor={id}>
        {label}
        {!required && <span className="font-normal text-muted-foreground">optional</span>}
      </FieldLabel>
      {saved && value === undefined ? (
        <div className="flex h-8 items-center gap-3">
          <span className="font-mono text-xs text-foreground" aria-label={state.last4 ? `Saved, ends in ${state.last4}` : "Saved"}>
            {state.last4 ? `•••• ${state.last4}` : "••••••••"}
          </span>
          <Button type="button" variant="secondary" size="sm" onClick={() => onChange("")}>
            Replace
          </Button>
          {!required && (
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>
              Clear
            </Button>
          )}
        </div>
      ) : value === null ? (
        <div className="flex h-8 items-center gap-3 text-xs text-muted-foreground">
          Cleared when you save.
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(undefined)}>
            Undo
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value ?? ""}
            onChange={(e) => onChange(e.target.value)}
            className="font-mono text-xs"
            aria-invalid={error ? true : undefined}
            autoFocus={saved}
          />
          {saved && (
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange(undefined)}>
              Cancel
            </Button>
          )}
        </div>
      )}
      {help && <FieldDescription>{help}</FieldDescription>}
      <FieldError>{error}</FieldError>
    </Field>
  );
}

/** Events grouped as in the catalogue, each with the severity it's sent with. */
function EventPicker({
  events,
  digest,
  minSeverity,
  onChange,
}: {
  events: NotificationEventType[];
  digest: boolean;
  minSeverity: FindingSeverity;
  onChange: (next: NotificationEventType[]) => void;
}) {
  const on = new Set(events);
  const ordered = (s: Set<NotificationEventType>) => NOTIFICATION_EVENT_TYPES.filter((t) => s.has(t));
  return (
    <div>
      {NOTIFICATION_GROUPS.map((group) => {
        const types = NOTIFICATION_EVENT_TYPES.filter((t) => NOTIFICATION_EVENTS[t].group === group);
        const all = types.every((t) => on.has(t));
        return (
          <div key={group} role="group" aria-label={NOTIFICATION_GROUP_LABELS[group]}>
            <div className="flex h-8 items-center justify-between border-b border-row-divider px-4">
              <span className="text-xs font-medium text-muted-foreground">{NOTIFICATION_GROUP_LABELS[group]}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  const next = new Set(on);
                  for (const t of types) all ? next.delete(t) : next.add(t);
                  onChange(ordered(next));
                }}
              >
                {all ? "None" : "All"}
              </Button>
            </div>
            {types.map((t) => {
              const info = NOTIFICATION_EVENTS[t];
              const id = `event-${t}`;
              return (
                <label key={t} htmlFor={id} className="flex min-h-10 cursor-pointer items-center gap-3 border-b border-row-divider px-4 py-2 hover:bg-group-header/60">
                  <Checkbox
                    id={id}
                    checked={on.has(t)}
                    onCheckedChange={(v) => {
                      const next = new Set(on);
                      v === true ? next.add(t) : next.delete(t);
                      onChange(ordered(next));
                    }}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm text-foreground">{info.label}</span>
                    <span className="text-xs text-muted-foreground">{info.description}</span>
                  </span>
                  {SEVERITY_RANK[info.severity] < SEVERITY_RANK[minSeverity] ? (
                    <span className="shrink-0 text-xs text-muted-foreground">below the minimum severity: not sent</span>
                  ) : (
                    digest && (info.urgent || info.severity === "critical") && <span className="shrink-0 text-xs text-muted-foreground">sent at once</span>
                  )}
                  <span className="flex w-28 shrink-0 justify-end gap-2">
                    {t === "finding.new" && <SeverityLabel severity="critical" />}
                    <SeverityLabel severity={info.severity} />
                  </span>
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function EnvironmentPicker({ environments, value, onChange }: { environments: Env[]; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const known = new Set(environments.map((e) => e.id));
  // Environments the channel names but that are gone (or unreadable) are kept as they are.
  const unknown = (value ?? []).filter((id) => !known.has(id));
  return (
    <Field>
      <FieldLabel>Environments</FieldLabel>
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={value === null} onCheckedChange={(v) => onChange(v === true ? null : environments.map((e) => e.id))} />
          All environments, including ones added later
        </label>
        {value !== null && (
          <div className="ml-6 flex flex-col gap-2">
            {environments.map((e) => (
              <label key={e.id} className="flex items-center gap-2">
                <Checkbox
                  checked={value.includes(e.id)}
                  onCheckedChange={(v) => onChange(v === true ? [...value, e.id] : value.filter((x) => x !== e.id))}
                />
                <span className="font-mono text-xs text-foreground">{e.name}</span>
              </label>
            ))}
            {unknown.length > 0 && <span className="text-xs text-muted-foreground">And {unknown.length} environment{unknown.length === 1 ? "" : "s"} you can&apos;t see.</span>}
            {value.length === 0 && <span className="text-xs text-muted-foreground">None: only events that don&apos;t belong to an environment are sent.</span>}
          </div>
        )}
      </div>
      <FieldDescription>Applies to findings, CVEs, deploys and environment status. Audit, scanner and account events are always sent.</FieldDescription>
    </Field>
  );
}

/** A generated signing secret, shown once after create. */
function RevealDialog({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => !open && onDone()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Signing secret</DialogTitle>
          <DialogDescription>
            Shown once. Your receiver checks each request&apos;s X-Rampart-Signature header with it. After this, only its last 4 characters are shown.
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input readOnly value={secret} aria-label="Signing secret" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              void navigator.clipboard.writeText(secret).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 2_000);
              });
            }}
          >
            {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Create or edit a channel: where it sends (settings and write-only
 * credentials), which events, and filters. Editing adds Send test, Resume and
 * the delivery log.
 */
export function ChannelEditor({ mode: initialMode, environments }: { mode: EditorMode; environments: Env[] }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const uid = useId();
  const editId = initialMode.kind === "edit" ? initialMode.channel.id : null;
  const { data: live } = useQuery({
    ...channelQuery(editId ?? ""),
    enabled: editId !== null,
    ...(initialMode.kind === "edit" ? { initialData: initialMode.channel } : {}),
  });
  const { data: settings } = useQuery(notificationSettingsQuery());
  const channel = initialMode.kind === "edit" ? (live ?? initialMode.channel) : null;
  const type = initialMode.kind === "edit" ? initialMode.channel.type : initialMode.type;

  const [base, setBase] = useState<FormState>(() => initialState(initialMode));
  const [form, setForm] = useState<FormState>(base);
  const [secrets, setSecrets] = useState<Record<string, string | null | undefined>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [revealed, setRevealed] = useState<{ id: string; secret: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const secretWrites = useMemo(
    () => Object.fromEntries(Object.entries(secrets).filter((e): e is [string, string | null] => e[1] === null || (typeof e[1] === "string" && e[1].length > 0))),
    [secrets],
  );
  const dirty = initialMode.kind === "new" || !sameState(form, base) || Object.keys(secretWrites).length > 0;

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setFieldErrors((e) => {
      const { [key]: _, ...rest } = e;
      return rest;
    });
  };
  const setConfig = (key: string, value: string) => {
    setForm((f) => ({ ...f, config: { ...f.config, [key]: value } }));
    setFieldErrors((e) => {
      const { [`config.${key}`]: _, ...rest } = e;
      return rest;
    });
  };
  const setSecret = (key: string, value: string | null | undefined) => {
    setSecrets((s) => ({ ...s, [key]: value }));
    setFieldErrors((e) => {
      const { [`secrets.${key}`]: _, ...rest } = e;
      return rest;
    });
  };

  // ⌘S / Ctrl+S saves.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        formRef.current?.requestSubmit();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function showErrors(e: unknown) {
    if (e instanceof ApiRequestError && e.issues?.length) {
      const byPath: Record<string, string> = {};
      const other: string[] = [];
      for (const issue of e.issues) {
        // "config.to.0" → the recipients field.
        const path = issue.path.replace(/^(config\.to)\.\d+$/, "$1");
        if (/^(name|events|environmentIds|minSeverity|digestMinutes|config\.\w+|secrets\.\w+)$/.test(path)) byPath[path] ??= issue.message;
        else other.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message);
      }
      setFieldErrors(byPath);
      setFormError(other.length ? other.join(" · ") : "Check the highlighted fields.");
    } else {
      setFormError(e instanceof Error ? e.message : "Couldn't save the channel.");
    }
  }

  async function save(event?: React.FormEvent) {
    event?.preventDefault();
    if (saving) return;
    setSaving(true);
    setFormError(null);
    setFieldErrors({});
    const config = configToApi(type, form.config);
    try {
      if (initialMode.kind === "new") {
        const created = await notificationApi.create({
          type,
          name: form.name,
          enabled: form.enabled,
          events: form.events,
          environmentIds: form.environmentIds,
          minSeverity: form.minSeverity,
          digestMinutes: form.digestMinutes,
          config,
          secrets: Object.fromEntries(Object.entries(secretWrites).filter((e): e is [string, string] => typeof e[1] === "string")),
        });
        void queryClient.invalidateQueries({ queryKey: notificationKeys.all });
        toast.add({ type: "success", title: `${created.channel.name} created` });
        if (created.revealed.signingSecret) setRevealed({ id: created.channel.id, secret: created.revealed.signingSecret });
        else router.replace(`/settings/notifications/${created.channel.id}`);
        return;
      }
      const patch = {
        ...(form.name !== base.name ? { name: form.name } : {}),
        ...(form.enabled !== base.enabled ? { enabled: form.enabled } : {}),
        ...(JSON.stringify(form.events) !== JSON.stringify(base.events) ? { events: form.events } : {}),
        ...(JSON.stringify(form.environmentIds) !== JSON.stringify(base.environmentIds) ? { environmentIds: form.environmentIds } : {}),
        ...(form.minSeverity !== base.minSeverity ? { minSeverity: form.minSeverity } : {}),
        ...(form.digestMinutes !== base.digestMinutes ? { digestMinutes: form.digestMinutes } : {}),
        ...(JSON.stringify(form.config) !== JSON.stringify(base.config) ? { config } : {}),
        ...(Object.keys(secretWrites).length ? { secrets: secretWrites } : {}),
      };
      const updated = await notificationApi.update(initialMode.channel.id, patch);
      queryClient.setQueryData(notificationKeys.channel(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: notificationKeys.all });
      const next = initialState({ kind: "edit", channel: updated });
      setBase(next);
      setForm(next);
      setSecrets({});
      toast.add({ type: "success", title: `${updated.name} saved` });
    } catch (e) {
      showErrors(e);
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    if (!channel) return;
    setTesting(true);
    try {
      const { ok, delivery } = await notificationApi.test(channel.id);
      if (ok) toast.add({ type: "success", title: "Test sent", description: delivery.responseStatus ? `The server answered ${delivery.responseStatus}.` : undefined });
      else toast.add({ type: "error", title: "Test failed", description: delivery.error ?? undefined });
    } catch (e) {
      toast.add({ type: "error", title: "Test failed", description: e instanceof Error ? e.message : undefined });
    } finally {
      setTesting(false);
      void queryClient.invalidateQueries({ queryKey: notificationKeys.all });
    }
  }

  async function resume() {
    if (!channel) return;
    try {
      const updated = await notificationApi.resume(channel.id);
      queryClient.setQueryData(notificationKeys.channel(updated.id), updated);
      void queryClient.invalidateQueries({ queryKey: notificationKeys.all });
      toast.add({ type: "success", title: `${updated.name} resumed` });
    } catch (e) {
      toast.add({ type: "error", title: "Couldn't resume", description: e instanceof Error ? e.message : undefined });
    }
  }

  const secretDefs = Object.entries(CHANNEL_SECRETS[type]) as [string, { label: string; required: boolean }][];
  const title = channel ? channel.name : `New ${CHANNEL_TYPE_LABELS[type]} channel`;

  return (
    <>
      <PageHeader title={title}>
        {channel && (
          <>
            {channel.paused && (
              <Button size="sm" variant="secondary" onClick={() => void resume()}>
                <PlayIcon data-icon="inline-start" />
                Resume
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              disabled={testing || dirty}
              title={dirty ? "Save first: the test uses the saved settings" : undefined}
              onClick={() => void sendTest()}
            >
              {testing ? <Spinner data-icon="inline-start" /> : <SendIcon data-icon="inline-start" />}
              Send test
            </Button>
          </>
        )}
        <Button size="sm" type="submit" form={`${uid}-form`} disabled={saving || !dirty}>
          {saving && <Spinner data-icon="inline-start" />}
          {channel ? "Save" : "Create channel"}
        </Button>
        {channel && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="More actions" />}>
              <EllipsisIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
                <Trash2Icon />
                Delete…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="flex h-10 touch:h-11 items-center gap-6 border-b border-row-divider px-4 text-xs text-muted-foreground">
          <Link href="/settings/notifications" className="inline-flex items-center gap-1 hover:text-foreground">
            <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
            Notifications
          </Link>
          <span>{CHANNEL_TYPE_LABELS[type]}</span>
          {channel && (
            <>
              <ChannelStateLabel channel={channel} />
              <span className="truncate font-mono">{channel.target}</span>
              <span>
                Last delivery <RelativeTime iso={channel.lastDelivery?.at ?? null} />
              </span>
            </>
          )}
        </div>
        <PublicUrlNotice settings={settings} />
        {channel?.paused && (
          <div role="status" className="flex min-h-9 flex-col justify-center gap-0.5 border-b border-row-divider px-4 py-2 text-xs">
            <span className="text-foreground">
              Paused <RelativeTime iso={channel.paused.at} /> after deliveries failed {channel.consecutiveFailures || "several"} times in a row. Nothing is sent until you resume it.
            </span>
            <span className="font-mono text-muted-foreground">{channel.paused.reason}</span>
          </div>
        )}

        <form id={`${uid}-form`} ref={formRef} onSubmit={(e) => void save(e)} noValidate>
          {formError && (
            <p role="alert" className="border-b border-row-divider px-4 py-2 text-xs text-destructive">
              {formError}
            </p>
          )}
          <Section title="Channel">
            <div className="grid max-w-3xl grid-cols-1 gap-5 px-4 py-4 md:grid-cols-2">
              <Field data-invalid={Boolean(fieldErrors.name)}>
                <FieldLabel htmlFor={`${uid}-name`}>Name</FieldLabel>
                <Input id={`${uid}-name`} value={form.name} onChange={(e) => set("name", e.target.value)} maxLength={80} autoComplete="off" />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>
              <Field>
                <FieldLabel>State</FieldLabel>
                <label className="flex h-8 items-center gap-2 text-sm">
                  <Checkbox checked={form.enabled} onCheckedChange={(v) => set("enabled", v === true)} />
                  Send notifications
                </label>
              </Field>
              {CONFIG_FIELDS[type].map((f) => (
                <Field key={f.key} data-invalid={Boolean(fieldErrors[`config.${f.key}`])}>
                  <FieldLabel htmlFor={`${uid}-${f.key}`}>{f.label}</FieldLabel>
                  <Input
                    id={`${uid}-${f.key}`}
                    value={form.config[f.key] ?? ""}
                    onChange={(e) => setConfig(f.key, e.target.value)}
                    placeholder={f.placeholder}
                    inputMode={f.inputMode}
                    autoComplete="off"
                    spellCheck={false}
                    className={f.mono ? "font-mono text-xs" : undefined}
                    aria-invalid={fieldErrors[`config.${f.key}`] ? true : undefined}
                  />
                  {f.description && <FieldDescription>{f.description}</FieldDescription>}
                  <FieldError>{fieldErrors[`config.${f.key}`]}</FieldError>
                </Field>
              ))}
              {type === "email" && (
                <>
                  <Field data-invalid={Boolean(fieldErrors["config.security"])}>
                    <FieldLabel>Encryption</FieldLabel>
                    <Select items={SECURITY_ITEMS} value={form.config.security ?? "starttls"} onValueChange={(v) => setConfig("security", String(v))}>
                      <SelectTrigger aria-label="Encryption" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SECURITY_ITEMS.map((i) => (
                          <SelectItem key={i.value} value={i.value}>
                            {i.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldDescription>Without encryption the password crosses the network in the clear: only allowed to private hosts.</FieldDescription>
                    <FieldError>{fieldErrors["config.security"]}</FieldError>
                  </Field>
                  <Field data-invalid={Boolean(fieldErrors["config.to"])}>
                    <FieldLabel htmlFor={`${uid}-to`}>To</FieldLabel>
                    <Textarea
                      id={`${uid}-to`}
                      value={form.config.to ?? ""}
                      onChange={(e) => setConfig("to", e.target.value)}
                      placeholder="ops@example.com, security@example.com"
                      rows={2}
                      aria-invalid={fieldErrors["config.to"] ? true : undefined}
                    />
                    <FieldDescription>Up to 20 addresses, separated by commas.</FieldDescription>
                    <FieldError>{fieldErrors["config.to"]}</FieldError>
                  </Field>
                </>
              )}
              {secretDefs.map(([field, def]) => (
                <SecretInput
                  key={field}
                  id={`${uid}-secret-${field}`}
                  label={def.label}
                  help={
                    channel && type === "webhook" && field === "signingSecret"
                      ? "Receivers check the X-Rampart-Signature header with it. Replacing it breaks receivers until they get the new one."
                      : SECRET_HELP[`${type}.${field}`]
                  }
                  required={def.required && !(initialMode.kind === "new" && type === "webhook" && field === "signingSecret")}
                  state={channel?.secrets[field]}
                  value={secrets[field]}
                  error={fieldErrors[`secrets.${field}`]}
                  onChange={(v) => setSecret(field, v)}
                />
              ))}
            </div>
            <p className="px-4 pb-4 text-xs text-muted-foreground">
              Credentials are encrypted at rest and never shown again: only their last 4 characters. Messages carry names, counts and links, never env values or
              secrets.
            </p>
          </Section>

          <Section title={`Events · ${form.events.length} of ${NOTIFICATION_EVENT_TYPES.length}`}>
            {fieldErrors.events && <p className="px-4 py-2 text-xs text-destructive">{fieldErrors.events}</p>}
            <EventPicker events={form.events} digest={form.digestMinutes > 0} minSeverity={form.minSeverity} onChange={(v) => set("events", v)} />
          </Section>

          <Section title="Filters">
            <div className="grid max-w-3xl grid-cols-1 gap-5 px-4 py-4 md:grid-cols-2">
              <EnvironmentPicker environments={environments} value={form.environmentIds} onChange={(v) => set("environmentIds", v)} />
              <div className="flex flex-col gap-5">
                <Field>
                  <FieldLabel>Minimum severity</FieldLabel>
                  <Select items={SEVERITY_ITEMS} value={form.minSeverity} onValueChange={(v) => set("minSeverity", v as FindingSeverity)}>
                    <SelectTrigger aria-label="Minimum severity" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SEVERITY_ITEMS.map((i) => (
                        <SelectItem key={i.value} value={i.value}>
                          {i.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription>Events below it are not sent, even when checked. New channels start at High so the first one isn&apos;t noisy.</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel>Delivery</FieldLabel>
                  <Select items={DIGEST_ITEMS} value={String(form.digestMinutes)} onValueChange={(v) => set("digestMinutes", Number(v))}>
                    <SelectTrigger aria-label="Delivery" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {DIGEST_ITEMS.map((i) => (
                        <SelectItem key={i.value} value={i.value}>
                          {i.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription>A digest batches events into one message. Critical and account security events are always sent at once. Repeats are sent once.</FieldDescription>
                </Field>
              </div>
            </div>
          </Section>
        </form>

        {channel && (
          <Section title="Delivery log">
            <DeliveryLog channelId={channel.id} />
          </Section>
        )}
      </div>

      {revealed && <RevealDialog secret={revealed.secret} onDone={() => router.replace(`/settings/notifications/${revealed.id}`)} />}
      {deleting && channel && (
        <DeleteChannelDialog
          channel={channel}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            queryClient.removeQueries({ queryKey: notificationKeys.channel(channel.id) });
            void queryClient.invalidateQueries({ queryKey: notificationKeys.channels() });
            router.replace("/settings/notifications");
          }}
        />
      )}
    </>
  );
}
