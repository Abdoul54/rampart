"use client";

import { Alert, AlertDescription } from "@bulkhead/ui/components/alert";
import { Button } from "@bulkhead/ui/components/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { QrCode } from "@/components/users/qr-code";
import { authClient } from "@/lib/auth-client";

type Step = { kind: "password" } | { kind: "scan"; uri: string; backupCodes: string[] } | { kind: "codes"; backupCodes: string[] };

const secretOf = (uri: string) => new URL(uri).searchParams.get("secret") ?? "";
/** "ABCD EFGH …": easier to type into an app by hand. */
const grouped = (key: string) => key.replace(/(.{4})/g, "$1 ").trim();

function errorText(error: { status: number; message?: string | undefined }, fallback: string) {
  if (error.status === 429) return "Too many attempts. Wait a minute, then try again.";
  return error.message || fallback;
}

/** Shows the backup codes once, with copy. */
export function BackupCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md border border-border bg-background p-3 font-mono text-sm" aria-label="Backup codes">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex items-center gap-3">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={async () => {
            await navigator.clipboard.writeText(codes.join("\n"));
            setCopied(true);
          }}
        >
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          {copied ? "Copied" : "Copy codes"}
        </Button>
        <p className="text-xs text-muted-foreground">Shown once. Each code works once, if you lose your authenticator.</p>
      </div>
    </div>
  );
}

/** Enrolment: password → QR code and manual key → a code from the app → backup codes. */
export function TwoFactorSetup({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function start(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const { data, error: e } = await authClient.twoFactor.enable({ password, method: "totp" });
    setPending(false);
    setPassword("");
    if (e || !data || !("totpURI" in data)) return setError(e?.status === 400 ? "That password isn't correct." : errorText(e ?? { status: 0 }, "Couldn't start the setup."));
    setStep({ kind: "scan", uri: data.totpURI, backupCodes: data.backupCodes });
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (step.kind !== "scan") return;
    setPending(true);
    setError(null);
    const { error: e } = await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") });
    setPending(false);
    if (e) return setError(e.status === 401 ? "That code didn't match. Check the time on your phone and try the next code." : errorText(e, "Couldn't verify the code."));
    setStep({ kind: "codes", backupCodes: step.backupCodes });
  }

  if (step.kind === "password") {
    return (
      <form onSubmit={start} noValidate>
        <FieldGroup>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Field>
            <FieldLabel htmlFor="tfa-password">Your password</FieldLabel>
            <Input id="tfa-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" disabled={pending || !password}>
              {pending && <Spinner data-icon="inline-start" />}
              Continue
            </Button>
            {onCancel && (
              <Button type="button" variant="ghost" onClick={onCancel}>
                Cancel
              </Button>
            )}
          </div>
        </FieldGroup>
      </form>
    );
  }

  if (step.kind === "scan") {
    return (
      <form onSubmit={confirm} noValidate className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start gap-6">
          <QrCode value={step.uri} />
          <div className="flex min-w-0 flex-1 flex-col gap-2 text-sm">
            <p>Scan the code with an authenticator app (1Password, Bitwarden, Google Authenticator…).</p>
            <p className="text-xs text-muted-foreground">Can&apos;t scan? Enter this key instead:</p>
            <code className="font-mono text-xs break-all text-foreground" aria-label="Manual setup key">
              {grouped(secretOf(step.uri))}
            </code>
          </div>
        </div>
        <FieldGroup>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Field>
            <FieldLabel htmlFor="tfa-code">6-digit code from the app</FieldLabel>
            <Input
              id="tfa-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              className="w-40 font-mono"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
            />
            <FieldDescription>Two-factor authentication turns on once a code matches.</FieldDescription>
          </Field>
          <div>
            <Button type="submit" disabled={pending || code.replace(/\s/g, "").length < 6}>
              {pending && <Spinner data-icon="inline-start" />}
              Verify and turn on
            </Button>
          </div>
        </FieldGroup>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">Two-factor authentication is on. Save these backup codes somewhere safe:</p>
      <BackupCodes codes={step.backupCodes} />
      <div>
        <Button onClick={onDone}>I&apos;ve saved them</Button>
      </div>
    </div>
  );
}
