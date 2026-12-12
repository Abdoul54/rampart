"use client";

import { parseApiError, setupSchema } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import { KeyRoundIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api/client";
import { authClient } from "@/lib/auth-client";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { NewPasswordFields } from "./new-password-fields";

/**
 * The setup link printed in the logs is /setup#token=<token>: the fragment
 * never reaches a server, proxy or access log. Read it, prefill the field and
 * remove it from the address bar (and history). Pasting the bare token works too.
 */
function tokenFromFragment(hash: string): string | null {
  const raw = hash.replace(/^#/, "");
  if (!raw) return null;
  const value =
    new URLSearchParams(raw).get("token") ?? (raw.includes("=") ? null : raw);
  return value?.trim() || null;
}

type Step = "idle" | "creating" | "signing-in";
const PENDING_LABEL: Record<Step, string> = {
  idle: "Create admin account",
  creating: "Creating account…",
  "signing-in": "Signing you in…",
};

export function SetupForm() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [fromLink, setFromLink] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [step, setStep] = useState<Step>("idle");
  const [error, setError] = useState<{
    message: string;
    attempt: number;
  } | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const nameRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  // Focus the token field once it's an input again ("Change", or a rejected token).
  const focusToken = useRef(false);

  useEffect(() => {
    const fromHash = tokenFromFragment(window.location.hash);
    if (window.location.hash)
      window.history.replaceState(null, "", window.location.pathname);
    if (fromHash) {
      setToken(fromHash);
      setFromLink(true);
      nameRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (fromLink || !focusToken.current) return;
    focusToken.current = false;
    tokenRef.current?.focus();
    tokenRef.current?.select();
  }, [fromLink]);

  function editToken() {
    focusToken.current = true;
    setFromLink(false);
  }

  function fail(message: string) {
    setError((e) => ({ message, attempt: (e?.attempt ?? 0) + 1 }));
    setStep("idle");
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = setupSchema.safeParse({
      token,
      name: form.get("name"),
      email: form.get("email"),
      password,
    });
    const errors = parsed.success ? {} : toFieldErrors(parsed.error.issues);
    // A typo here would lock you out: there is no password reset yet.
    if (password !== confirm) errors.confirm = "Passwords don't match";
    setError(null);
    setFieldErrors(errors);
    if (!parsed.success || errors.confirm) {
      if (errors.token) editToken();
      return;
    }

    setStep("creating");
    try {
      const res = await api.api.setup.$post({ json: parsed.data });
      if (res.status !== 201) {
        const apiError = parseApiError(await res.json().catch(() => null));
        if (res.status === 409) {
          router.replace("/login");
          return;
        }
        if (apiError?.error.issues)
          setFieldErrors(toFieldErrors(apiError.error.issues));
        if (res.status === 403) {
          setFieldErrors({ token: "Rampart didn't accept this token." });
          editToken();
          fail(
            "That setup token isn't valid. Open the setup link again from Rampart's logs: the token changes every time Rampart restarts.",
          );
        } else {
          fail(
            apiError?.error.message ??
              "Setup failed. Check the API logs, then try again.",
          );
        }
        return;
      }

      // Signing in is its own request, so it gets its own audit entry.
      setStep("signing-in");
      const { error: signInError } = await authClient.signIn.email({
        email: parsed.data.email,
        password: parsed.data.password,
      });
      router.replace(signInError ? "/login" : "/");
      router.refresh();
    } catch {
      fail(
        "Couldn't reach the Rampart API. Check that it's running, then try again.",
      );
    }
  }

  const invalid = (name: string) => Boolean(fieldErrors[name]);
  const clear = (name: string) => {
    if (!fieldErrors[name]) return;
    setFieldErrors((f) => {
      const next = { ...f };
      delete next[name];
      return next;
    });
  };

  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup className="gap-4">
        {error && (
          <Alert
            key={error.attempt}
            variant="destructive"
            className="notice-in"
          >
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        )}

        {fromLink ? (
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="glass-control grid size-8 shrink-0 place-items-center rounded-lg text-primary"
            >
              <KeyRoundIcon className="size-4" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 leading-snug">
              <span className="text-sm font-medium">Setup token</span>
              <span className="text-sm text-muted-foreground">
                Filled in from your setup link.
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={editToken}
              aria-label="Change setup token"
            >
              Change
            </Button>
            <input type="hidden" id="token" name="token" value={token} />
          </div>
        ) : (
          <Field data-invalid={invalid("token")}>
            <FieldLabel htmlFor="token">Setup token</FieldLabel>
            <Input
              ref={tokenRef}
              id="token"
              name="token"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              required
              className="font-mono"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                clear("token");
              }}
              aria-invalid={invalid("token")}
            />
            {fieldErrors.token ? (
              <FieldError>{fieldErrors.token}</FieldError>
            ) : (
              <FieldDescription>
                Rampart prints it in its logs (
                <code className="text-xs text-foreground">
                  docker logs rampart
                </code>
                ) while no admin exists, with a link that fills it in.
              </FieldDescription>
            )}
          </Field>
        )}

        <div aria-hidden="true" className="h-px bg-foreground/[0.06]" />

        {/* Side by side from md up, so the whole form fits a laptop screen. */}
        <div className="grid gap-4 md:grid-cols-2">
          <Field data-invalid={invalid("name")}>
            <FieldLabel htmlFor="name">Name</FieldLabel>
            <Input
              ref={nameRef}
              id="name"
              name="name"
              autoComplete="name"
              required
              onChange={() => clear("name")}
              aria-invalid={invalid("name")}
            />
            <FieldError>{fieldErrors.name}</FieldError>
          </Field>
          <Field data-invalid={invalid("email")}>
            <FieldLabel htmlFor="email">Email</FieldLabel>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="username"
              required
              onChange={() => clear("email")}
              aria-invalid={invalid("email")}
            />
            <FieldError>{fieldErrors.email}</FieldError>
          </Field>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <NewPasswordFields
            password={password}
            confirm={confirm}
            onPasswordChange={(v) => {
              setPassword(v);
              clear("password");
            }}
            onConfirmChange={(v) => {
              setConfirm(v);
              clear("confirm");
            }}
            errors={{
              password: fieldErrors.password,
              confirm: fieldErrors.confirm,
            }}
          />
        </div>
        <Button type="submit" disabled={step !== "idle"} className="mt-1">
          {step !== "idle" && <Spinner data-icon="inline-start" />}
          {PENDING_LABEL[step]}
        </Button>
      </FieldGroup>
    </form>
  );
}
