"use client";

import { type CreatedLink, type GrantInput, inviteUserSchema } from "@bulkhead/shared";
import { Alert, AlertDescription } from "@bulkhead/ui/components/alert";
import { Button } from "@bulkhead/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@bulkhead/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { userApi } from "@/lib/users";
import { CopyLink } from "./copy-link";
import { GrantFields } from "./grant-fields";

/** Invite: name, email, initial grants → a one-time link, shown once. */
export function InviteDialog({ open, onOpenChange, onInvited }: { open: boolean; onOpenChange: (open: boolean) => void; onInvited: () => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [grants, setGrants] = useState<GrantInput[]>([{ role: "viewer", environmentId: null }]);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<{ name: string; link: CreatedLink } | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setEmail("");
    setGrants([{ role: "viewer", environmentId: null }]);
    setFieldErrors({});
    setError(null);
    setPending(false);
    setCreated(null);
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = inviteUserSchema.safeParse({ name, email, grants });
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error.issues));
      return;
    }
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      const { user, link } = await userApi.invite(parsed.data);
      setCreated({ name: user.name, link });
      onInvited();
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) setFieldErrors({ email: e.message });
      else setError(e instanceof Error ? e.message : "Couldn't invite this user.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>Invite link for {created.name}</DialogTitle>
              <DialogDescription>They open it, choose a password and can then log in.</DialogDescription>
            </DialogHeader>
            <CopyLink link={created.link} />
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} noValidate className="flex flex-col gap-6">
            <DialogHeader>
              <DialogTitle>Invite a user</DialogTitle>
              <DialogDescription>No email is sent: you get a one-time link to pass on.</DialogDescription>
            </DialogHeader>
            <FieldGroup>
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              <Field data-invalid={Boolean(fieldErrors.name)}>
                <FieldLabel htmlFor="invite-name">Name</FieldLabel>
                <Input id="invite-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="off" />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>
              <Field data-invalid={Boolean(fieldErrors.email)}>
                <FieldLabel htmlFor="invite-email">Email</FieldLabel>
                <Input id="invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
                <FieldError>{fieldErrors.email}</FieldError>
              </Field>
              <Field>
                <FieldLabel>Access</FieldLabel>
                <FieldDescription>A role everywhere, or only in one environment. Add more than one if needed.</FieldDescription>
                <div className="flex flex-col gap-2">
                  {grants.map((g, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <GrantFields label={`Grant ${i + 1}`} value={g} onChange={(next) => setGrants(grants.map((x, j) => (j === i ? next : x)))} />
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove grant ${i + 1}`} onClick={() => setGrants(grants.filter((_, j) => j !== i))}>
                        <XIcon />
                      </Button>
                    </div>
                  ))}
                  <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setGrants([...grants, { role: "viewer", environmentId: null }])}>
                    <PlusIcon data-icon="inline-start" />
                    Add access
                  </Button>
                  {grants.length === 0 && <p className="text-xs text-muted-foreground">No access: they can log in but see nothing until you add a role.</p>}
                </div>
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                {pending && <Spinner data-icon="inline-start" />}
                Create invite link
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
