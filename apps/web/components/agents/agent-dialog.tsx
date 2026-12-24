"use client";

import { type AgentEnrollmentView, type AgentTrustMode, type AgentView, agentRepinCommand, type EnvironmentView } from "@rampart/shared";
import { Alert, AlertDescription } from "@rampart/ui/components/alert";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { CopyButton } from "@rampart/ui/components/copy-button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { FieldGroup } from "@rampart/ui/components/field";
import { Skeleton } from "@rampart/ui/components/skeleton";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { StatusDot } from "@/components/status-dot";
import { ApiRequestError } from "@/lib/api/errors";
import { AGENT_MODE_LABEL, agentApi, agentKeys, agentQuery, agentSetupQuery, suggestedAgentUrl } from "@/lib/agents";
import { environmentKeys } from "@/lib/environments";
import type { FieldErrors } from "@/lib/form";
import { EnrollmentTargetFields, parseTarget, TargetSkeleton } from "./add-agent-dialog";
import { CommandBlock, EnrollmentSteps } from "./enrollment";

const minorOf = (v: string) => v.split(".").slice(0, 2).join(".");

/** The agent's state as a dot and a label (never colour alone). */
export function agentStatus(agent: AgentView): { colour: string; label: string } {
  if (agent.state === "revoked") return { colour: "bg-status-exited", label: "Revoked" };
  if (agent.state === "pending") return { colour: "bg-status-exited", label: "Waiting for enrollment" };
  if (agent.incompatible) return { colour: "bg-error", label: "Incompatible version" };
  return agent.connected ? { colour: "bg-status-running", label: "Connected" } : { colour: "bg-error", label: "Not connected" };
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[8rem_1fr] items-baseline gap-3 border-b border-row-divider py-2 text-sm max-sm:grid-cols-1 max-sm:gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all text-foreground">{children}</dd>
    </div>
  );
}

const mono = (value: string | null) => (value ? <span className="font-mono text-xs">{value}</span> : <span className="text-muted-foreground">Not reported yet</span>);

/** An agent environment's agent: what it reports, Rampart's pin, re-enroll and revoke (admins). */
export function AgentDialog({ env, open, onOpenChange }: { env: EnvironmentView; open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient();
  const { data: agent } = useQuery({ ...agentQuery(env.id), enabled: open });
  const { data: setup } = useQuery({ ...agentSetupQuery(), enabled: open });
  const [view, setView] = useState<"facts" | "reenroll" | "steps">("facts");
  const [enrollment, setEnrollment] = useState<AgentEnrollmentView | null>(null);
  const [url, setUrl] = useState("");
  const [trust, setTrust] = useState<AgentTrustMode>("pin");
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [revoking, setRevoking] = useState(false);

  useEffect(() => {
    if (!open) return;
    setView("facts");
    setEnrollment(null);
    setErrors({});
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!setup) return;
    setUrl(suggestedAgentUrl(setup));
    setTrust(setup.pins ? "pin" : "system");
  }, [setup]);

  async function issue(event: React.FormEvent) {
    event.preventDefault();
    const target = parseTarget(url);
    if (!target.ok) {
      setErrors(target.errors);
      return;
    }
    setErrors({});
    setError(null);
    setPending(true);
    try {
      setEnrollment(await agentApi.enroll(env.id, { url: target.url, trust }));
      setView("steps");
      void queryClient.invalidateQueries({ queryKey: agentKeys.detail(env.id) });
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Couldn't reach the Rampart API.");
    } finally {
      setPending(false);
    }
  }

  const status = agent ? agentStatus(agent) : null;
  const versionMismatch = agent?.version && setup && minorOf(agent.version) !== minorOf(setup.version);

  return (
    <>
      <Dialog open={open && !revoking} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              Agent of <span className="font-mono">{env.name}</span>
            </DialogTitle>
            <DialogDescription>
              {view === "facts"
                ? "What the agent reports when it connects. Its mode is display only: the agent enforces it itself."
                : view === "reenroll"
                  ? "A new token enrolls the agent again, with a new key. The current key keeps working until the agent uses it; unused older tokens stop working now."
                  : "Run these on the agent's host. This page follows it as it enrolls."}
            </DialogDescription>
          </DialogHeader>

          {view === "steps" && enrollment && setup && (
            <EnrollmentSteps envId={env.id} envName={env.name} enrollment={enrollment} version={setup.version} />
          )}

          {view === "reenroll" && (
            <form id="agent-reenroll" onSubmit={issue} noValidate>
              {setup ? (
                <FieldGroup>
                  {error && (
                    <Alert variant="destructive">
                      <AlertDescription>{error}</AlertDescription>
                    </Alert>
                  )}
                  <EnrollmentTargetFields setup={setup} url={url} onUrl={setUrl} trust={trust} onTrust={setTrust} errors={errors} />
                </FieldGroup>
              ) : (
                <TargetSkeleton />
              )}
            </form>
          )}

          {view === "facts" &&
            (agent && status && setup ? (
              <div className="flex flex-col gap-5">
                <dl>
                  <Fact label="Status">
                    <span className="inline-flex items-center gap-2">
                      <StatusDot colour={status.colour} />
                      {status.label}
                      {agent.state === "pending" && agent.enrollmentExpiresAt && (
                        <span className="text-muted-foreground">(a token is out)</span>
                      )}
                    </span>
                  </Fact>
                  <Fact label="Mode">{agent.mode ? AGENT_MODE_LABEL[agent.mode] : <span className="text-muted-foreground">Not reported yet</span>}</Fact>
                  <Fact label="Version">
                    {mono(agent.version)}
                    {versionMismatch && (
                      <span className="mt-1 block text-xs text-muted-foreground">
                        Rampart runs {minorOf(setup.version)}: run the agent with the same minor version.
                      </span>
                    )}
                  </Fact>
                  <Fact label="Host name">{mono(agent.hostname)}</Fact>
                  <Fact label="Remote address">{mono(agent.remoteAddress)}</Fact>
                  <Fact label="Last connected">
                    <RelativeTime iso={agent.lastConnectedAt} />
                  </Fact>
                  <Fact label="Key fingerprint">
                    {agent.keyFingerprint ? (
                      <span className="inline-flex max-w-full items-center gap-1">
                        <span className="min-w-0 font-mono text-xs break-all">{agent.keyFingerprint}</span>
                        <CopyButton text={agent.keyFingerprint} aria-label="Copy the key fingerprint" />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">No key enrolled</span>
                    )}
                  </Fact>
                </dl>

                <section className="flex flex-col gap-2">
                  <h3 className="text-sm font-medium text-foreground">Rampart&apos;s TLS pin</h3>
                  {setup.pins ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        When Rampart&apos;s certificate changes, connected agents get the new pin, signed. An agent that was offline logs
                        the key Rampart presents and waits: check it against this one, then pin it on the agent&apos;s host.
                      </p>
                      {setup.pins.map((pin) => (
                        <CommandBlock key={pin} text={pin} label="the pin" />
                      ))}
                      <CommandBlock text={agentRepinCommand(setup.pins[0])} label="the repin command" />
                    </>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Rampart doesn&apos;t serve HTTPS itself here, so agents trust the system CAs: there is no pin to change.
                    </p>
                  )}
                </section>
              </div>
            ) : (
              <div className="flex flex-col gap-2" aria-label="Loading the agent">
                {Array.from({ length: 7 }, (_, i) => (
                  <Skeleton key={i} className="h-8 w-full" />
                ))}
              </div>
            ))}

          <DialogFooter className="sm:justify-between">
            {view === "facts" ? (
              <>
                <Button variant="destructive" disabled={agent?.state !== "enrolled"} onClick={() => setRevoking(true)}>
                  Revoke…
                </Button>
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  <Button variant="ghost" onClick={() => onOpenChange(false)}>
                    Close
                  </Button>
                  <Button variant="secondary" disabled={!setup} onClick={() => setView("reenroll")}>
                    {agent?.state === "enrolled" ? "Re-enroll…" : "New enrollment token…"}
                  </Button>
                </div>
              </>
            ) : view === "reenroll" ? (
              <>
                <Button variant="ghost" onClick={() => setView("facts")}>
                  Back
                </Button>
                <Button type="submit" form="agent-reenroll" disabled={pending || !setup}>
                  {pending && <Spinner data-icon="inline-start" />}
                  Issue a token
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setView("facts")}>
                  Back
                </Button>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDestructiveDialog
        open={revoking}
        onOpenChange={(o) => !o && setRevoking(false)}
        title={`Revoke the agent of ${env.name}?`}
        description="Rampart stops trusting the agent's key and closes its tunnel now. Scans waiting for the agent are dropped. The environment and its settings stay; enroll the agent again with a new token to reconnect."
        confirmName={env.name}
        actionLabel="Revoke agent"
        onConfirm={async (typed) => {
          const next = await agentApi.revoke(env.id, typed);
          queryClient.setQueryData(agentKeys.detail(env.id), next);
          void queryClient.invalidateQueries({ queryKey: environmentKeys.all });
          toast.add({ type: "success", title: `Agent of ${env.name} revoked`, description: "Its tunnel is closed." });
          setRevoking(false);
        }}
      />
    </>
  );
}
