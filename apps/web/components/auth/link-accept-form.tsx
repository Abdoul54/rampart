"use client";

import { type LinkPreview, passwordSchema } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Field, FieldError, FieldGroup, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { linkApi } from "@/lib/users";
import { AuthHeading } from "./auth-heading";
import { Skeleton } from "@rampart/ui/components/skeleton";

/**
 * Invite and password reset links: /invite#<token>, /reset-password#<token>.
 * The token is in the fragment, so it never reaches a server log or proxy;
 * it's read here, removed from the address bar, and only sent in a POST body.
 */
export function LinkAcceptForm({ kind }: { kind: "invite" | "password_reset" }) {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<{ password?: string; confirm?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Read the fragment once: the effect can run twice (Strict Mode in dev), and the
  // first run has already removed it from the address bar.
  const fragment = useRef<string | null>(null);

  useEffect(() => {
    if (fragment.current === null) {
      fragment.current = window.location.hash.slice(1);
      window.history.replaceState(null, "", window.location.pathname);
    }
    const t = fragment.current;
    if (!t) {
      setInvalid("This link is incomplete. Copy the whole link, including the part after #.");
      return;
    }
    setToken(t);
    linkApi
      .preview(t)
      .then((p) => (p.kind === kind ? setPreview(p) : setInvalid("This link is not valid. Ask an admin for a new one.")))
      .catch((e) => setInvalid(e instanceof ApiRequestError ? e.message : "Couldn't reach Rampart. Try again in a moment."));
  }, [kind]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = passwordSchema.safeParse(password);
    if (!parsed.success) return setErrors({ password: parsed.error.issues[0]?.message ?? "Invalid password" });
    if (password !== confirm) return setErrors({ confirm: "The passwords don't match" });
    if (!token) return;
    setErrors({});
    setError(null);
    setPending(true);
    try {
      await linkApi.accept(token, parsed.data);
      router.replace(`/login?${kind === "invite" ? "welcome" : "reset"}=1`);
    } catch (e) {
      setPending(false);
      if (e instanceof ApiRequestError && e.code === "link_invalid") setInvalid(e.message);
      else setError(e instanceof ApiRequestError ? e.message : "Couldn't save the password. Try again.");
    }
  }

  const title = kind === "invite" ? "Join Rampart" : "Choose a new password";
  if (invalid) {
    return (
      <>
        <AuthHeading title={title} />
        <Alert variant="destructive">
          <AlertDescription>{invalid}</AlertDescription>
        </Alert>
        <Link href="/login" className="text-sm text-foreground underline-offset-4 hover:underline">
          Go to log in
        </Link>
      </>
    );
  }
  if (!preview) {
    return (
      <>
        <AuthHeading title={title} />
        {/* The form's shape while the link is checked: two fields and the button. */}
        <div role="status" className="flex flex-col gap-6">
          <span className="sr-only">Checking the link</span>
          {[0, 1].map((i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className="w-40" />
              <Skeleton className="h-8 w-full rounded-md" />
            </div>
          ))}
          <Skeleton className="h-8 w-full rounded-md" />
        </div>
      </>
    );
  }
  return (
    <>
      <AuthHeading
        title={title}
        description={
          kind === "invite"
            ? `Hi ${preview.name}. Choose a password for ${preview.email}.`
            : `New password for ${preview.email}. You'll be signed out everywhere else.`
        }
      />
      <form onSubmit={submit} noValidate>
        <FieldGroup>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {/* Lets password managers save the right account. */}
          <input type="email" name="email" autoComplete="username" value={preview.email} readOnly hidden />
          <Field data-invalid={Boolean(errors.password)}>
            <FieldLabel htmlFor="new-password">Password (at least 12 characters)</FieldLabel>
            <Input id="new-password" type="password" autoComplete="new-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={Boolean(errors.password)} />
            <FieldError>{errors.password}</FieldError>
          </Field>
          <Field data-invalid={Boolean(errors.confirm)}>
            <FieldLabel htmlFor="confirm-password">Repeat password</FieldLabel>
            <Input id="confirm-password" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-invalid={Boolean(errors.confirm)} />
            <FieldError>{errors.confirm}</FieldError>
          </Field>
          <Button type="submit" disabled={pending}>
            {pending && <Spinner data-icon="inline-start" />}
            {kind === "invite" ? "Create account" : "Set password"}
          </Button>
        </FieldGroup>
      </form>
    </>
  );
}
