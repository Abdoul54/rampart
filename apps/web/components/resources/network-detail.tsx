"use client";

import type { NetworkDetail } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { useHostChange } from "@/lib/permissions";
import { isGone, networkQuery, resourceApi, resourceKeys } from "@/lib/resources";
import { DetailHeader, GoneNotice, Muted, RedactedRows, Row, Section, UsedByRows } from "./detail-parts";

export function NetworkDetailView({ envId, initial }: { envId: string; initial: NetworkDetail }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: network, error } = useQuery({ ...networkQuery(envId, initial.id), initialData: initial });
  const manage = useHostChange("resources:manage", envId);
  const [removing, setRemoving] = useState(false);
  const back = `/env/${envId}/networks`;

  if (isGone(error)) return <GoneNotice what="network" name={network.name} backHref={back} back="networks" />;

  const blocked = network.builtIn
    ? "Docker's built-in networks can't be removed"
    : network.isSelf
      ? "Rampart itself is attached to it"
      : network.containers > 0
        ? "Remove or disconnect the attached containers first"
        : manage.reason;
  return (
    <>
      <DetailHeader back="Networks" backHref={back} title={network.name} marker={network.isSelf ? "this Rampart" : network.builtIn ? "built-in" : null}>
        <ReadOnlyAgentNote envId={envId} permission="resources:manage" />
        {manage.offered && (
          <Button variant="secondary" size="sm" disabled={blocked !== null} title={blocked ?? undefined} onClick={() => setRemoving(true)}>
            <Trash2Icon data-icon="inline-start" />
            Remove…
          </Button>
        )}
      </DetailHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-3 text-xs text-muted-foreground">
          <span className="font-mono text-foreground">{network.id}</span>
          <span>
            created <RelativeTime iso={network.created} fallback="unknown" />
          </span>
        </div>

        <Section title={`Containers (${network.usedBy.length})`}>
          <UsedByRows
            envId={envId}
            users={network.usedBy}
            extra={(u: NetworkDetail["usedBy"][number]) => [u.ipv4, u.ipv6].filter(Boolean).join(" · ") || (u.state === "running" ? "" : "not connected while stopped")}
            empty="No containers are attached"
          />
        </Section>

        <Section title="Details">
          <Row label="Driver" mono>
            {network.driver}
          </Row>
          <Row label="Scope">{network.scope}</Row>
          <Row label="Subnets" mono>
            {network.subnets.join(", ") || <Muted>None</Muted>}
          </Row>
          <Row label="Gateways" mono>
            {network.gateways.join(", ") || <Muted>None</Muted>}
          </Row>
          <Row label="Internal">{network.internal ? "Yes: no route to the outside" : "No"}</Row>
          <Row label="Attachable">{network.attachable ? "Yes" : "No"}</Row>
          <Row label="IPv6">{network.ipv6 ? "Enabled" : "Disabled"}</Row>
          <Row label="Stack">{network.project ? <span className="font-mono text-xs">{network.project}</span> : <Muted>None</Muted>}</Row>
        </Section>

        <Section title={`Driver options (${network.options.length})`}>
          <RedactedRows items={network.options} empty="No options" />
        </Section>

        <Section title={`Labels (${network.labels.length})`}>
          <RedactedRows items={network.labels} empty="No labels" />
        </Section>
      </div>

      {removing && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setRemoving(false)}
          title={`Remove ${network.name}?`}
          description="The network is removed. Compose recreates its networks on the next deploy."
          confirmName={network.name}
          actionLabel="Remove network"
          onConfirm={async (confirmName) => {
            await resourceApi.removeNetwork(envId, network.id, confirmName);
            toast.add({ type: "success", title: `${network.name} removed` });
            queryClient.removeQueries({ queryKey: resourceKeys.detail(envId, "networks", network.id) });
            void queryClient.invalidateQueries({ queryKey: resourceKeys.all(envId, "networks") });
            router.push(back);
          }}
        />
      )}
    </>
  );
}
