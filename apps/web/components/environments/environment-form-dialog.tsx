"use client";

import { createEnvironmentSchema, type EnvironmentView, type HealthSnapshot } from "@bulkhead/shared";
import { Alert, AlertDescription } from "@bulkhead/ui/components/alert";
import { Button } from "@bulkhead/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bulkhead/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@bulkhead/ui/components/field";
import { Input } from "@bulkhead/ui/components/input";
import { Spinner } from "@bulkhead/ui/components/spinner";
import { useEffect, useState } from "react";
import { ApiRequestError } from "@/lib/api/errors";
import { environmentApi, formatBytes } from "@/lib/environments";
import { type FieldErrors, toFieldErrors } from "@/lib/form";
import { ConnectionError } from "./connection-error";
import { StatusDot } from "./status";

function TestResult({ result }: { result: HealthSnapshot }) {
  if (result.status === "online" && result.host) {
    const h = result.host;
    return (
      <p className="flex items-center gap-2 text-sm text-foreground">
        <StatusDot status="online" />
        Connected: Docker <span className="font-mono text-xs">{h.dockerVersion}</span> · {h.cpus} CPUs ·{" "}
        {formatBytes(h.memoryBytes)} · {result.latencyMs} ms
      </p>
    );
  }
  return result.error ? <ConnectionError error={result.error} showHint /> : null;
}

/** Add (no `environment`) or edit an environment. Admin-only: shows raw endpoints and errors. */
export function EnvironmentFormDialog({
  open,
  onOpenChange,
  environment,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment?: EnvironmentView;
  onSaved: (env: EnvironmentView) => void;
}) {
  const editing = Boolean(environment);
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HealthSnapshot | null>(null);
  const [busy, setBusy] = useState<"test" | "detect" | "save" | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(environment?.name ?? "");
    setEndpoint(environment?.endpoint ?? "");
    setFieldErrors({});
    setError(null);
    setResult(null);
    setBusy(null);
  }, [open, environment]);

  function handleError(e: unknown) {
    if (e instanceof ApiRequestError) {
      if (e.issues) setFieldErrors(toFieldErrors(e.issues));
      if (e.status === 409) setFieldErrors({ name: e.message });
      else setError(e.message);
    } else {
      setError("Couldn't reach the Bulkhead API.");
    }
  }

  async function test(value = endpoint) {
    const parsed = createEnvironmentSchema.shape.endpoint.safeParse(value);
    if (!parsed.success) {
      setFieldErrors({ endpoint: parsed.error.issues[0]?.message ?? "Invalid endpoint" });
      return;
    }
    setBusy("test");
    setError(null);
    setFieldErrors({});
    try {
      setResult(await environmentApi.testConnection(parsed.data));
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(null);
    }
  }

  async function detect() {
    setBusy("detect");
    try {
      const suggested = await environmentApi.suggestedEndpoint();
      setEndpoint(suggested);
      if (!name) setName("local");
      await test(suggested);
    } catch (e) {
      handleError(e);
      setBusy(null);
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const parsed = createEnvironmentSchema.safeParse({ name, endpoint });
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error.issues));
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const saved = environment
        ? await environmentApi.update(environment.id, parsed.data)
        : await environmentApi.create(parsed.data);
      onSaved(saved);
      onOpenChange(false);
    } catch (e) {
      handleError(e);
      setBusy(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={save} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit environment" : "Add environment"}</DialogTitle>
            <DialogDescription>A Docker Engine Bulkhead connects to.</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <Field data-invalid={Boolean(fieldErrors.name)}>
              <FieldLabel htmlFor="env-name">Name</FieldLabel>
              <Input
                id="env-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                className="font-mono"
                aria-invalid={Boolean(fieldErrors.name)}
              />
              <FieldError>{fieldErrors.name}</FieldError>
            </Field>
            <Field data-invalid={Boolean(fieldErrors.endpoint)}>
              <FieldLabel htmlFor="env-endpoint">Endpoint</FieldLabel>
              <Input
                id="env-endpoint"
                value={endpoint}
                onChange={(e) => {
                  setEndpoint(e.target.value);
                  setResult(null);
                }}
                placeholder="unix:///var/run/docker.sock"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                aria-invalid={Boolean(fieldErrors.endpoint)}
              />
              {fieldErrors.endpoint ? (
                <FieldError>{fieldErrors.endpoint}</FieldError>
              ) : (
                <FieldDescription>
                  A socket path, or <span className="font-mono">tcp://host:port</span>. Plain TCP has
                  no authentication: only use it for a socket proxy on a private network.
                </FieldDescription>
              )}
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => void test()} disabled={busy !== null || !endpoint}>
                {busy === "test" && <Spinner data-icon="inline-start" />}
                Test connection
              </Button>
              {!editing && (
                <Button type="button" variant="ghost" size="sm" onClick={() => void detect()} disabled={busy !== null}>
                  {busy === "detect" && <Spinner data-icon="inline-start" />}
                  Detect local Docker
                </Button>
              )}
            </div>
            {result && <TestResult result={result} />}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy !== null}>
              {busy === "save" && <Spinner data-icon="inline-start" />}
              {editing ? "Save changes" : "Add environment"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
