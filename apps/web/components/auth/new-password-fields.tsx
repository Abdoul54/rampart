"use client";

import { PASSWORD_MIN_LENGTH } from "@rampart/shared";
import { Field, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { cn } from "@rampart/ui/lib/utils";
import { CheckIcon } from "lucide-react";
import { useState } from "react";
import { PasswordInput } from "./password-input";

/**
 * A met requirement: its check pops in the moment it becomes true, so typing
 * gets an answer before submitting does. Unmet, it's a quiet hint, never an error.
 */
function Requirement({ met, children }: { met: boolean; children: React.ReactNode }) {
  return (
    <p className={cn("flex items-center gap-1.5 text-sm", met ? "text-foreground" : "text-muted-foreground")}>
      <span aria-hidden="true" className="grid size-3.5 place-items-center">
        {met ? <CheckIcon className="check-in size-3.5 text-primary" strokeWidth={2.5} /> : <span className="size-1 rounded-full bg-current" />}
      </span>
      {children}
      <span className="sr-only">{met ? " (done)" : ""}</span>
    </p>
  );
}

/**
 * Password and confirmation for a new account or a reset. A mismatch is only
 * an error once you've left the confirmation field (or submitted), not while
 * you're still typing it.
 */
export function NewPasswordFields({
  ids = { password: "password", confirm: "confirm" },
  password,
  confirm,
  onPasswordChange,
  onConfirmChange,
  errors,
  autoFocus,
}: {
  ids?: { password: string; confirm: string };
  password: string;
  confirm: string;
  onPasswordChange: (value: string) => void;
  onConfirmChange: (value: string) => void;
  errors: { password?: string | undefined; confirm?: string | undefined };
  autoFocus?: boolean;
}) {
  const [confirmLeft, setConfirmLeft] = useState(false);
  const longEnough = password.length >= PASSWORD_MIN_LENGTH;
  const matches = confirm.length > 0 && confirm === password;
  const mismatch = errors.confirm ?? (confirmLeft && confirm.length > 0 && !matches ? "Passwords don't match" : undefined);

  return (
    <>
      <Field data-invalid={Boolean(errors.password)}>
        <FieldLabel htmlFor={ids.password}>Password</FieldLabel>
        <PasswordInput
          id={ids.password}
          name="password"
          autoComplete="new-password"
          autoFocus={autoFocus}
          required
          value={password}
          onChange={(e) => onPasswordChange(e.target.value)}
          aria-invalid={Boolean(errors.password)}
          aria-describedby={`${ids.password}-rule`}
        />
        {errors.password ? (
          <FieldError>{errors.password}</FieldError>
        ) : (
          <div id={`${ids.password}-rule`}>
            <Requirement met={longEnough}>At least {PASSWORD_MIN_LENGTH} characters</Requirement>
          </div>
        )}
      </Field>
      <Field data-invalid={Boolean(mismatch)}>
        <FieldLabel htmlFor={ids.confirm}>Confirm password</FieldLabel>
        <PasswordInput
          id={ids.confirm}
          name="confirm"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => {
            onConfirmChange(e.target.value);
            setConfirmLeft(false);
          }}
          onBlur={() => setConfirmLeft(true)}
          aria-invalid={Boolean(mismatch)}
        />
        {mismatch ? <FieldError>{mismatch}</FieldError> : matches && <Requirement met>Passwords match</Requirement>}
      </Field>
    </>
  );
}
