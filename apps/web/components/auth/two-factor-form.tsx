"use client";

import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";

function messageFor(status: number, backup: boolean): string {
  switch (status) {
    case 401:
      return backup ? "That backup code isn't valid or was already used." : "That code didn't match. Try the next one from your app.";
    case 429:
      return "Too many attempts. Wait, then try again (repeated wrong codes lock two-factor sign-in for 15 minutes).";
    default:
      return "Your sign-in expired. Log in again.";
  }
}

/** Second step of sign-in: a code from the authenticator app, or a backup code. */
export function TwoFactorForm() {
  const router = useRouter();
  const [backup, setBackup] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const value = code.trim();
    const { error: e } = backup
      ? await authClient.twoFactor.verifyBackupCode({ code: value })
      : await authClient.twoFactor.verifyTotp({ code: value.replace(/\s/g, "") });
    if (e) {
      setPending(false);
      setError(messageFor(e.status, backup));
      return;
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <form onSubmit={submit} noValidate>
      <FieldGroup className="gap-4">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Field>
          <FieldLabel htmlFor="code">{backup ? "Backup code" : "6-digit code"}</FieldLabel>
          <Input
            id="code"
            key={backup ? "backup" : "totp"}
            autoComplete="one-time-code"
            inputMode={backup ? "text" : "numeric"}
            className="font-mono"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
        <Button type="submit" disabled={pending || !code.trim()}>
          {pending && <Spinner data-icon="inline-start" />}
          Verify
        </Button>
        <div className="flex justify-between text-xs text-muted-foreground">
          <button
            type="button"
            className="underline-offset-4 hover:text-foreground hover:underline"
            onClick={() => {
              setBackup(!backup);
              setCode("");
              setError(null);
            }}
          >
            {backup ? "Use the authenticator app" : "Use a backup code"}
          </button>
          <Link href="/login" className="underline-offset-4 hover:text-foreground hover:underline">
            Start over
          </Link>
        </div>
      </FieldGroup>
    </form>
  );
}
