"use client";

import { AGENT_ENV_FILE, type AgentEnrollmentView, type AgentMode, agentCommands, enrollmentEnvFile } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { CopyButton } from "@rampart/ui/components/copy-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@rampart/ui/components/tabs";
import { ToggleGroup, ToggleGroupItem } from "@rampart/ui/components/toggle-group";
import { cn } from "@rampart/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { StatusDot } from "@/components/status-dot";
import { AGENT_MODE_LABEL, agentQuery } from "@/lib/agents";
import { environmentKeys } from "@/lib/environments";

/** A command or file to paste on the agent's host, with its own copy button. Content, so it sits on an opaque surface. */
export function CommandBlock({ text, label, className }: { text: string; label: string; className?: string }) {
  return (
    <div className={cn("relative rounded-md border border-border bg-background", className)}>
      <pre className="py-2 pr-10 pl-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-foreground">{text}</pre>
      <CopyButton text={text} aria-label={`Copy ${label}`} className="absolute top-1 right-1" />
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium text-foreground">
        <span className="mr-2 text-muted-foreground tabular-nums">{n}.</span>
        {title}
      </h3>
      {children}
    </section>
  );
}

const MODE_HINT: Record<AgentMode, string> = {
  full: "Rampart can manage this host: its containers, images, volumes, networks and stacks, and terminals. That is root-equivalent control of the host.",
  "read-only": "Rampart can list, inspect, read logs and stats, and scan images. The agent refuses every change, whatever Rampart asks.",
};

function expiry(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** What to run on the agent's host for one enrollment, then the agent's progress, live. */
export function EnrollmentSteps({
  envId,
  envName,
  enrollment,
  version,
}: {
  envId: string;
  envName: string;
  enrollment: AgentEnrollmentView;
  version: string;
}) {
  const [mode, setMode] = useState<AgentMode>("full");
  const commands = agentCommands(version, mode);
  const envFile = enrollmentEnvFile(enrollment);

  function download() {
    const url = URL.createObjectURL(new Blob([envFile], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = AGENT_ENV_FILE;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-5">
      <Step n={1} title={<>Save this on the host as <span className="font-mono text-xs">{AGENT_ENV_FILE}</span></>}>
        <CommandBlock text={envFile} label={AGENT_ENV_FILE} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Shown once. The token works once and expires at {expiry(enrollment.expiresAt)}.
          </p>
          <Button variant="outline" size="sm" onClick={download}>
            <DownloadIcon data-icon="inline-start" />
            Download
          </Button>
        </div>
      </Step>

      <Step n={2} title="Choose what Rampart may do there">
        <ToggleGroup
          value={[mode]}
          onValueChange={(v: string[]) => v[0] && setMode(v[0] as AgentMode)}
          variant="outline"
          size="sm"
          aria-label="Agent mode"
          className="w-fit"
        >
          <ToggleGroupItem value="full">{AGENT_MODE_LABEL.full}</ToggleGroupItem>
          <ToggleGroupItem value="read-only">{AGENT_MODE_LABEL["read-only"]}</ToggleGroupItem>
        </ToggleGroup>
        <p className="text-xs text-muted-foreground">{MODE_HINT[mode]} The agent enforces its mode itself; Rampart only shows it.</p>
      </Step>

      <Step n={3} title="Enroll, then start the agent">
        <Tabs defaultValue="compose" className="gap-2">
          <TabsList>
            <TabsTrigger value="compose">Compose</TabsTrigger>
            <TabsTrigger value="run">docker run</TabsTrigger>
          </TabsList>
          <TabsContent value="compose" className="flex flex-col gap-2">
            <CommandBlock text={commands.enroll} label="the enroll command" />
            <CommandBlock text={commands.compose} label="the compose commands" />
          </TabsContent>
          <TabsContent value="run" className="flex flex-col gap-2">
            <CommandBlock text={commands.enroll} label="the enroll command" />
            <CommandBlock text={commands.run} label="the docker run command" />
          </TabsContent>
        </Tabs>
      </Step>

      <AgentProgress envId={envId} envName={envName} />
    </div>
  );
}

/** Waits for the agent to enroll and connect, polling every 2 s while it hasn't. */
export function AgentProgress({ envId, envName }: { envId: string; envName: string }) {
  const queryClient = useQueryClient();
  const [connected, setConnected] = useState(false);
  const { data: agent } = useQuery(agentQuery(envId, { waiting: !connected }));
  const now = Boolean(agent?.connected);
  useEffect(() => {
    if (now === connected) return;
    setConnected(now);
    // The environment's status, host facts and mode follow.
    if (now) void queryClient.invalidateQueries({ queryKey: environmentKeys.all });
  }, [now, connected, queryClient]);

  let dot = "bg-status-restarting";
  let text: React.ReactNode = "Waiting for the agent to enroll…";
  let waiting = true;
  if (agent?.incompatible) {
    dot = "bg-severity-critical";
    text = "The agent connected with a protocol this Rampart can't speak: run the agent with Rampart's version.";
    waiting = false;
  } else if (agent?.connected) {
    dot = "bg-status-running";
    waiting = false;
    text = (
      <>
        Connected{agent.hostname && <>: <span className="font-mono text-xs">{agent.hostname}</span></>}
        {agent.version && <>, agent <span className="font-mono text-xs">{agent.version}</span></>}
        {agent.mode && <>, {AGENT_MODE_LABEL[agent.mode].toLowerCase()}</>}
      </>
    );
  } else if (agent?.state === "enrolled") {
    text = "Enrolled. Waiting for the agent to connect…";
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
      <p role="status" className="flex min-w-0 items-center gap-2 text-sm text-foreground">
        <StatusDot colour={dot} changing={waiting} />
        <span className="min-w-0">{text}</span>
      </p>
      {agent?.connected && (
        <Button size="sm" render={<Link href={`/env/${envId}`} />} nativeButton={false}>
          Open {envName}
        </Button>
      )}
    </div>
  );
}
