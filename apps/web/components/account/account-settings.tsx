"use client";

import { changePasswordSchema, type SessionView } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { ErrorText } from "@rampart/ui/components/notice-text";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { XIcon } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { PageHeader } from "@/components/shell/page-header";
import { SessionsTable } from "@/components/users/sessions-table";
import { ApiRequestError } from "@/lib/api/errors";
import { authClient } from "@/lib/auth-client";
import { dashboardKeys } from "@/lib/dashboard";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { useNotice } from "@/lib/notices";
import { useMe } from "@/lib/permissions";
import { accountApi, mySessionsQuery, userKeys } from "@/lib/users";
import { reportError } from "@/lib/report-error";
import { BackupCodes, TwoFactorSetup } from "./two-factor-setup";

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

function PasswordForm() {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", confirm: "" });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = changePasswordSchema.safeParse(form);
    if (!parsed.success) return setFieldErrors(toFieldErrors(parsed.error.issues));
    if (form.newPassword !== form.confirm) return setFieldErrors({ confirm: "The passwords don't match" });
    setFieldErrors({});
    setError(null);
    setPending(true);
    try {
      const { otherSessionsRevoked } = await accountApi.changePassword(parsed.data.currentPassword, parsed.data.newPassword);
      setForm({ currentPassword: "", newPassword: "", confirm: "" });
      toast.add({
        type: "success",
        title: "Password changed",
        description: otherSessionsRevoked ? `Signed out of ${otherSessionsRevoked} other session${otherSessionsRevoked === 1 ? "" : "s"}.` : undefined,
      });
      await queryClient.invalidateQueries({ queryKey: userKeys.mySessions });
    } catch (e) {
      if (e instanceof ApiRequestError && e.issues) setFieldErrors(toFieldErrors(e.issues));
      else if (e instanceof ApiRequestError && e.status === 400) setFieldErrors({ currentPassword: e.message });
      else setError(e instanceof Error ? e.message : "Couldn't change the password.");
    } finally {
      setPending(false);
    }
  }

  const input = (name: keyof typeof form, label: string, autoComplete: string) => (
    <Field data-invalid={Boolean(fieldErrors[name])}>
      <FieldLabel htmlFor={`pw-${name}`}>{label}</FieldLabel>
      <Input
        id={`pw-${name}`}
        type="password"
        autoComplete={autoComplete}
        value={form[name]}
        onChange={(e) => setForm({ ...form, [name]: e.target.value })}
        aria-invalid={Boolean(fieldErrors[name])}
      />
      <FieldError>{fieldErrors[name]}</FieldError>
    </Field>
  );

  return (
    <form onSubmit={submit} noValidate className="max-w-sm px-4 py-4">
      <FieldGroup>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {input("currentPassword", "Current password", "current-password")}
        {input("newPassword", "New password (at least 12 characters)", "new-password")}
        {input("confirm", "Repeat new password", "new-password")}
        <div>
          <Button type="submit" disabled={pending}>
            {pending && <Spinner data-icon="inline-start" />}
            Change password
          </Button>
          <p className="pt-2 text-xs text-muted-foreground">Your other sessions are signed out. This one stays.</p>
        </div>
      </FieldGroup>
    </form>
  );
}

/** Password-confirmed action (regenerate backup codes, turn 2FA off). */
function PasswordAction({ label, onSubmit, onCancel }: { label: string; onSubmit: (password: string) => Promise<string | null>; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <form
      noValidate
      className="flex max-w-sm flex-col gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        setError(await onSubmit(password));
        setPending(false);
      }}
    >
      <FieldLabel htmlFor="tfa-action-password">Your password</FieldLabel>
      <Input id="tfa-action-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      {error && <ErrorText className="text-xs">{error}</ErrorText>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending || !password}>
          {pending && <Spinner data-icon="inline-start" />}
          {label}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function TwoFactorSection() {
  const me = useMe();
  const router = useRouter();
  const queryClient = useQueryClient();
  const params = useSearchParams();
  const [mode, setMode] = useState<"idle" | "setup" | "regenerate" | "disable">(params.get("enrol") === "1" && !me.twoFactor.enabled ? "setup" : "idle");
  const [codes, setCodes] = useState<string[] | null>(null);
  const { enabled, required, enrolBy } = me.twoFactor;
  const note = useNotice("2fa_account");
  // The page's own state, and the checklist's "Turn on two-factor".
  function changed() {
    router.refresh();
    void queryClient.invalidateQueries({ queryKey: dashboardKeys.onboarding });
  }

  if (mode === "setup") {
    return (
      <div className="px-4 py-4">
        <TwoFactorSetup
          onDone={() => {
            setMode("idle");
            changed();
          }}
          onCancel={() => setMode("idle")}
        />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 px-4 py-4 text-sm">
      {enabled ? (
        <p>On: you enter a code from your authenticator app when you log in.</p>
      ) : (
        <p>
          Off: you log in with your password only.
          {required
            ? ` Two-factor authentication is required for your account${enrolBy ? `: set it up by ${new Date(enrolBy).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}.`
            : null}
        </p>
      )}
      {note.open && (
        <div className="flex max-w-xl items-start justify-between gap-4 rounded-md border border-border bg-group-header py-2 pr-2 pl-3 text-xs text-muted-foreground">
          <p className="py-1">
            <span className="text-foreground">Recommended.</span> With two-factor on, someone who gets your password still can&apos;t log in. Setting it up takes a
            minute with any authenticator app.
          </p>
          <Button variant="ghost" size="xs" onClick={note.dismiss} aria-label="Dismiss the two-factor recommendation">
            <XIcon data-icon="inline-start" />
            Dismiss
          </Button>
        </div>
      )}
      {codes && <BackupCodes codes={codes} />}
      {mode === "regenerate" && (
        <PasswordAction
          label="Generate new codes"
          onCancel={() => setMode("idle")}
          onSubmit={async (password) => {
            const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
            if (error || !data) return error?.status === 429 ? "Too many attempts. Wait a minute." : "That password isn't correct.";
            setCodes(data.backupCodes);
            setMode("idle");
            return null;
          }}
        />
      )}
      {mode === "disable" && (
        <PasswordAction
          label="Turn off 2FA"
          onCancel={() => setMode("idle")}
          onSubmit={async (password) => {
            const { error } = await authClient.twoFactor.disable({ password });
            if (error) return error.status === 403 ? "Two-factor authentication is required for your account." : "That password isn't correct.";
            setMode("idle");
            changed();
            return null;
          }}
        />
      )}
      {mode === "idle" && (
        <div className="flex gap-2">
          {enabled ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => setMode("regenerate")}>
                New backup codes
              </Button>
              {!required && (
                <Button size="sm" variant="ghost" onClick={() => setMode("disable")}>
                  Turn off
                </Button>
              )}
            </>
          ) : (
            <Button size="sm" onClick={() => setMode("setup")}>
              Set up two-factor authentication
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function AccountSettings() {
  const me = useMe();
  const queryClient = useQueryClient();
  const { data: sessions = [] } = useQuery(mySessionsQuery());
  const [busy, setBusy] = useState<string | null>(null);

  async function revoke(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: userKeys.mySessions });
    } catch (e) {
      reportError("Couldn't revoke", e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader title="Account" />
      <div className="flex-1 overflow-y-auto">
        <div className="flex h-10 touch:h-11 items-center gap-6 border-b border-row-divider px-4 text-xs text-muted-foreground">
          <span className="text-sm text-foreground">{me.user.name}</span>
          <span>{me.user.email}</span>
        </div>
        <Section title="Two-factor authentication">
          <TwoFactorSection />
        </Section>
        <Section title="Password">
          <PasswordForm />
        </Section>
        <Section
          title="Sessions"
          actions={
            sessions.length > 1 ? (
              <Button variant="ghost" size="xs" disabled={busy === "others"} onClick={() => void revoke("others", accountApi.revokeOtherSessions)}>
                Sign out other sessions
              </Button>
            ) : null
          }
        >
          <SessionsTable sessions={sessions} busy={busy} onRevoke={(s: SessionView) => void revoke(s.id, () => accountApi.revokeSession(s.id))} />
        </Section>
      </div>
    </>
  );
}
