"use client";

import { loginSchema } from "@bulkhead/shared";
import { Alert, AlertDescription } from "@bulkhead/ui/components/alert";
import { Button } from "@bulkhead/ui/components/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { type FieldErrors, toFieldErrors } from "@/lib/form";

function messageFor(status: number): string {
  switch (status) {
    case 401:
      return "Incorrect email or password.";
    case 429:
      return "Too many attempts. Wait a minute, then try again.";
    case 403:
      return "This sign-in request was blocked. Reload the page and try again.";
    default:
      return "Couldn't sign in. Check that the Bulkhead API is running, then try again.";
  }
}

export function LoginForm({ notice }: { notice?: string | undefined }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = loginSchema.safeParse({
      email: form.get("email"),
      password: form.get("password"),
    });
    setError(null);
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error.issues));
      return;
    }
    setFieldErrors({});
    setPending(true);

    const { data, error: signInError } = await authClient.signIn.email(parsed.data);
    if (signInError) {
      setPending(false);
      setError(messageFor(signInError.status));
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
      <FieldGroup>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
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
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            aria-invalid={Boolean(fieldErrors.password)}
          />
          <FieldError>{fieldErrors.password}</FieldError>
        </Field>
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          Log in
        </Button>
      </FieldGroup>
    </form>
  );
}
