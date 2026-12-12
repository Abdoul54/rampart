"use client";

import { loginSchema } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { PasswordInput } from "./password-input";

function messageFor(status: number): string {
  switch (status) {
    case 401:
      return "Incorrect email or password.";
    case 429:
      return "Too many attempts. Wait a minute, then try again.";
    case 403:
      return "This sign-in request was blocked. Reload the page and try again.";
    default:
      return "Couldn't sign in. Check that the Rampart API is running, then try again.";
  }
}

export function LoginForm({ notice }: { notice?: string | undefined }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  // Keyed by attempt, so the same message after a second wrong password still answers.
  const [error, setError] = useState<{ message: string; attempt: number } | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = loginSchema.safeParse({
      email: form.get("email"),
      password: form.get("password"),
    });
    if (!parsed.success) {
      setError(null);
      setFieldErrors(toFieldErrors(parsed.error.issues));
      return;
    }
    setFieldErrors({});
    setPending(true);

    const { data, error: signInError } = await authClient.signIn.email(parsed.data);
    if (signInError) {
      setPending(false);
      setError((e) => ({ message: messageFor(signInError.status), attempt: (e?.attempt ?? 0) + 1 }));
      // Wrong password is the usual cause: ready to retype it, email kept.
      if (signInError.status === 401) {
        passwordRef.current?.focus();
        passwordRef.current?.select();
      }
      return;
    }
    if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      router.push("/login/two-factor");
      return;
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup className="gap-4">
        {error && (
          <Alert key={error.attempt} variant="destructive" className="notice-in">
            <AlertDescription>{error.message}</AlertDescription>
          </Alert>
        )}
        {notice && !error && (
          <Alert>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        <Field data-invalid={Boolean(fieldErrors.email)}>
          <FieldLabel htmlFor="email">Email</FieldLabel>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            autoFocus
            required
            aria-invalid={Boolean(fieldErrors.email)}
          />
          <FieldError>{fieldErrors.email}</FieldError>
        </Field>
        <Field data-invalid={Boolean(fieldErrors.password)}>
          <div className="flex items-center justify-between">
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <Link
              href="/help/reset-password"
              className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Forgot password? See docs
            </Link>
          </div>
          <PasswordInput
            ref={passwordRef}
            id="password"
            name="password"
            autoComplete="current-password"
            required
            aria-invalid={Boolean(fieldErrors.password)}
          />
          <FieldError>{fieldErrors.password}</FieldError>
        </Field>
        <Button type="submit" disabled={pending} className="mt-1">
          {pending && <Spinner data-icon="inline-start" />}
          {pending ? "Logging in…" : "Log in"}
        </Button>
      </FieldGroup>
    </form>
  );
}
