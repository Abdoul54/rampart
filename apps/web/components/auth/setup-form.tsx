"use client";

import {
  PASSWORD_MIN_LENGTH,
  parseApiError,
  setupSchema,
} from "@bulkhead/shared";
import { Alert, AlertDescription } from "@bulkhead/ui/components/alert";
import { Button } from "@bulkhead/ui/components/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { api } from "@/lib/api/client";
import { authClient } from "@/lib/auth-client";
import { type FieldErrors, toFieldErrors } from "@/lib/form";

export function SetupForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = setupSchema.safeParse({
      token: form.get("token"),
      name: form.get("name"),
      email: form.get("email"),
      password: form.get("password"),
    });
    const errors = parsed.success ? {} : toFieldErrors(parsed.error.issues);
    // A typo here would lock you out: there is no password reset yet.
    if (form.get("password") !== form.get("confirm")) errors.confirm = "Passwords don't match";
    setError(null);
    setFieldErrors(errors);
    if (!parsed.success || errors.confirm) return;

    setPending(true);
    try {
      const res = await api.api.setup.$post({ json: parsed.data });
      if (res.status !== 201) {
        const apiError = parseApiError(await res.json().catch(() => null));
        if (res.status === 409) {
          router.replace("/login");
          return;
        }
        if (apiError?.error.issues) setFieldErrors(toFieldErrors(apiError.error.issues));
        setError(
          res.status === 403
            ? "That setup token isn't valid. Copy it again from the API logs: it changes every time the API restarts."
            : (apiError?.error.message ?? "Setup failed. Check the API logs, then try again."),
        );
        setPending(false);
        return;
      }

      // Signing in is its own request, so it gets its own audit entry.
      const { error: signInError } = await authClient.signIn.email({
        email: parsed.data.email,
        password: parsed.data.password,
      });
      router.replace(signInError ? "/login" : "/");
      router.refresh();
    } catch {
      setError("Couldn't reach the Bulkhead API. Check that it's running, then try again.");
      setPending(false);
    }
  }

  const invalid = (name: string) => Boolean(fieldErrors[name]);

  return (
    <form onSubmit={onSubmit} noValidate>
      <FieldGroup>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Field data-invalid={invalid("token")}>
          <FieldLabel htmlFor="token">Setup token</FieldLabel>
          <Input
            id="token"
            name="token"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
            className="font-mono"
            aria-invalid={invalid("token")}
          />
          {fieldErrors.token ? (
            <FieldError>{fieldErrors.token}</FieldError>
          ) : (
            <FieldDescription>Printed in the API logs when no admin exists.</FieldDescription>
          )}
        </Field>
        <Field data-invalid={invalid("name")}>
          <FieldLabel htmlFor="name">Name</FieldLabel>
          <Input id="name" name="name" autoComplete="name" required aria-invalid={invalid("name")} />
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
            aria-invalid={invalid("email")}
          />
          <FieldError>{fieldErrors.email}</FieldError>
        </Field>
        <Field data-invalid={invalid("password")}>
          <FieldLabel htmlFor="password">Password</FieldLabel>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={PASSWORD_MIN_LENGTH}
            required
            aria-invalid={invalid("password")}
          />
          {fieldErrors.password ? (
            <FieldError>{fieldErrors.password}</FieldError>
          ) : (
            <FieldDescription>At least {PASSWORD_MIN_LENGTH} characters.</FieldDescription>
          )}
        </Field>
        <Field data-invalid={invalid("confirm")}>
          <FieldLabel htmlFor="confirm">Confirm password</FieldLabel>
          <Input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            required
            aria-invalid={invalid("confirm")}
          />
          <FieldError>{fieldErrors.confirm}</FieldError>
        </Field>
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}
          Create admin account
        </Button>
      </FieldGroup>
    </form>
  );
}
