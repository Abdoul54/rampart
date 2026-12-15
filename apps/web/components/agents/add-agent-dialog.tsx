"use client";

import { type AgentEnrollmentView, type AgentSetupView, type AgentTrustMode, agentUrlSchema, createAgentEnvironmentSchema, type EnvironmentView } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Skeleton } from "@rampart/ui/components/skeleton";
import { Spinner } from "@rampart/ui/components/spinner";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { agentApi, agentSetupQuery, suggestedAgentUrl } from "@/lib/agents";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { EnrollmentSteps } from "./enrollment";

/** Where the agent reaches Rampart, and how it trusts Rampart's TLS: for a new agent and for re-enrolling one. */
export function EnrollmentTargetFields({
  setup,
  url,
  onUrl,
  trust,
  onTrust,
  errors,
}: {
  setup: AgentSetupView;
  url: string;
  onUrl: (url: string) => void;
  trust: AgentTrustMode;
  onTrust: (trust: AgentTrustMode) => void;
  errors: FieldErrors;
}) {
  const canPin = setup.pins !== null;
  return (
    <>
      <Field data-invalid={Boolean(errors.url)}>
        <FieldLabel htmlFor="agent-url">Rampart&apos;s address, as the agent reaches it</FieldLabel>
        <Input
          id="agent-url"
          value={url}
          onChange={(e) => onUrl(e.target.value)}
          placeholder="https://rampart.example.com:9443"
          autoComplete="off"
          spellCheck={false}
          inputMode="url"
          className="font-mono"
          aria-invalid={Boolean(errors.url)}
        />
        {errors.url ? (
          <FieldError>{errors.url}</FieldError>
        ) : (
          <FieldDescription>The agent dials out to it over HTTPS: the host needs no open port.</FieldDescription>
        )}
      </Field>
      <Field>
        <FieldLabel id="agent-trust-label">How the agent trusts Rampart</FieldLabel>
        <ToggleGroup
          value={[trust]}
          onValueChange={(v: string[]) => v[0] && onTrust(v[0] as AgentTrustMode)}
          variant="outline"
          size="sm"
          aria-labelledby="agent-trust-label"
          className="w-fit"
        >
          <ToggleGroupItem value="pin" disabled={!canPin}>
            Pin Rampart&apos;s certificate
          </ToggleGroupItem>
          <ToggleGroupItem value="system">System CAs</ToggleGroupItem>
        </ToggleGroup>
        <FieldDescription>
          {trust === "pin"
            ? "The agent accepts only Rampart's own TLS key, self-signed included. Rampart sends it the new one when the certificate changes."
            : canPin
              ? "For Rampart behind a reverse proxy with a publicly trusted certificate (it must pass WebSockets on /ws/agent). Rampart's identity key is still checked."
              : "Rampart doesn't serve HTTPS itself here, so there's no certificate to pin: the agent trusts the system CAs, and Rampart's identity key is still checked."}
        </FieldDescription>
      </Field>
    </>
  );
}

/** The enrollment target, validated like the API does. */
export function parseTarget(url: string): { ok: true; url: string } | { ok: false; errors: FieldErrors } {
  const parsed = agentUrlSchema.safeParse(url);
  if (!parsed.success) return { ok: false, errors: { url: parsed.error.issues[0]?.message ?? "Enter Rampart's address" } };
  return { ok: true, url: parsed.data };
}

export function TargetSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-label="Loading Rampart's address and certificate">
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-2/3" />
    </div>
  );
}

/** Environments → Add → Agent: name it, choose how it reaches Rampart, then follow it as it enrolls. */
export function AddAgentDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (env: EnvironmentView) => void;
}) {
  const { data: setup } = useQuery({ ...agentSetupQuery(), enabled: open });
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [trust, setTrust] = useState<AgentTrustMode>("pin");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<{ env: EnvironmentView; enrollment: AgentEnrollmentView } | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setErrors({});
    setError(null);
    setPending(false);
    setCreated(null);
  }, [open]);

  // Prefill once the defaults arrive.
  useEffect(() => {
    if (!open || !setup) return;
    setUrl(suggestedAgentUrl(setup));
    setTrust(setup.pins ? "pin" : "system");
  }, [open, setup]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsedName = createAgentEnvironmentSchema.shape.name.safeParse(name);
    const target = parseTarget(url);
    const next: FieldErrors = { ...(target.ok ? {} : target.errors) };
    if (!parsedName.success) next.name = parsedName.error.issues[0]?.message ?? "Enter a name";
    setErrors(next);
    if (!parsedName.success || !target.ok) return;
    setPending(true);
    setError(null);
    try {
      const result = await agentApi.create({ name: parsedName.data, url: target.url, trust });
      setCreated({ env: result.environment, enrollment: result.enrollment });
      onCreated(result.environment);
    } catch (e) {
      if (e instanceof ApiRequestError) {
        if (e.issues) setErrors(toFieldErrors(e.issues));
        else if (e.status === 409) setErrors({ name: e.message });
        else setError(e.message);
      } else {
        setError("Couldn't reach the Rampart API.");
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        {created && setup ? (
          <div className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>
                Connect <span className="font-mono">{created.env.name}</span>
              </DialogTitle>
              <DialogDescription>Run these on the Docker host the agent will connect. This page follows it as it enrolls.</DialogDescription>
            </DialogHeader>
            <EnrollmentSteps envId={created.env.id} envName={created.env.name} enrollment={created.enrollment} version={setup.version} />
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={submit} noValidate className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Add an agent</DialogTitle>
              <DialogDescription>
                For a Docker host other than this one. The agent runs next to that host&apos;s Docker and dials out to Rampart.
              </DialogDescription>
            </DialogHeader>
            {setup ? (
              <FieldGroup>
                {error && (
                  <Alert variant="destructive">
                    <AlertDescription>{error}</AlertDescription>
                  </Alert>
                )}
                <Field data-invalid={Boolean(errors.name)}>
                  <FieldLabel htmlFor="agent-name">Name</FieldLabel>
                  <Input
                    id="agent-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                    className="font-mono"
                    placeholder="edge-1"
                    aria-invalid={Boolean(errors.name)}
                  />
                  <FieldError>{errors.name}</FieldError>
                </Field>
                <EnrollmentTargetFields setup={setup} url={url} onUrl={setUrl} trust={trust} onTrust={setTrust} errors={errors} />
              </FieldGroup>
            ) : (
              <TargetSkeleton />
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !setup}>
                {pending && <Spinner data-icon="inline-start" />}
                Create enrollment
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
