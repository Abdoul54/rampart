"use client";

import type { VolumeDetail } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { useHostChange } from "@/lib/permissions";
import { isGone, resourceApi, resourceKeys, volumeQuery } from "@/lib/resources";
import { DetailHeader, GoneNotice, Muted, RedactedRows, Row, Section, UsedByRows } from "./detail-parts";

export function VolumeDetailView({ envId, initial }: { envId: string; initial: VolumeDetail }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: volume, error } = useQuery({ ...volumeQuery(envId, initial.name), initialData: initial });
  const manage = useHostChange("resources:manage", envId);
  const [removing, setRemoving] = useState(false);
  const back = `/env/${envId}/volumes`;

  if (isGone(error)) return <GoneNotice what="volume" name={volume.name} backHref={back} back="volumes" />;

  const blocked = volume.isSelf ? "Rampart itself uses this volume" : volume.containers > 0 ? "Remove the containers using it first" : manage.reason;
  return (
    <>
      <DetailHeader back="Volumes" backHref={back} title={volume.name} marker={volume.isSelf ? "this Rampart" : volume.anonymous ? "anonymous" : null}>
        <ReadOnlyAgentNote envId={envId} permission="resources:manage" />
        {manage.offered && (
          <Button variant="secondary" size="sm" disabled={blocked !== null} title={blocked ?? undefined} onClick={() => setRemoving(true)}>
            <Trash2Icon data-icon="inline-start" />
            Remove…
          </Button>
        )}
      </DetailHeader>

      <div className="flex-1 overflow-y-auto">
        <Section title={`Used by (${volume.usedBy.length})`}>
          <UsedByRows
            envId={envId}
            users={volume.usedBy}
            extra={(u: VolumeDetail["usedBy"][number]) => `${u.destination}${u.readOnly ? " (read-only)" : ""}`}
            empty="No containers use this volume"
          />
        </Section>

        <Section title="Details">
          <Row label="Driver" mono>
            {volume.driver}
          </Row>
          <Row label="Scope">{volume.scope}</Row>
          <Row label="Created">
            <RelativeTime iso={volume.created} fallback="unknown" />
          </Row>
          <Row label="Stack">
            {volume.project ? (
              <Link href={`/env/${envId}/stacks`} className="font-mono text-xs underline-offset-2 hover:underline">
                {volume.project}
              </Link>
            ) : (
              <Muted>None</Muted>
            )}
          </Row>
          <Row label="Anonymous">{volume.anonymous ? "Yes: created for a container without a name" : "No"}</Row>
          {volume.mountpoint && (
            <Row label="Host path" mono>
              {volume.mountpoint}
            </Row>
          )}
        </Section>

        <Section title={`Driver options (${volume.options.length})`}>
          <RedactedRows items={volume.options} empty="No options" />
        </Section>

        <Section title={`Labels (${volume.labels.length})`}>
          <RedactedRows items={volume.labels} empty="No labels" />
        </Section>
      </div>

      {removing && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setRemoving(false)}
          title={`Delete ${volume.name}?`}
          description="The volume and all its data are deleted. This can't be undone."
          confirmName={volume.name}
          actionLabel="Delete volume"
          onConfirm={async (confirmName) => {
            await resourceApi.removeVolume(envId, volume.name, confirmName);
            toast.add({ type: "success", title: `${volume.name} deleted` });
            queryClient.removeQueries({ queryKey: resourceKeys.detail(envId, "volumes", volume.name) });
            void queryClient.invalidateQueries({ queryKey: resourceKeys.all(envId, "volumes") });
            router.push(back);
          }}
        />
      )}
    </>
  );
}
