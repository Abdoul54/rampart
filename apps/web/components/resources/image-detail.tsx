"use client";

import { type ImageDetail, imageDisplayName } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Checkbox } from "@rampart/ui/components/checkbox";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import { Field, FieldLabel } from "@rampart/ui/components/field";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLineIcon, Trash2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { ReadOnlyAgentNote } from "@/components/agents/read-only-note";
import { useHostChange } from "@/lib/permissions";
import { formatSize, imageQuery, isGone, resourceApi, resourceKeys } from "@/lib/resources";
import { DetailHeader, GoneNotice, Muted, RedactedRows, Row, Section, UsedByRows } from "./detail-parts";
import { PullDialog } from "./pull-dialog";

export function ImageDetailView({ envId, initial }: { envId: string; initial: ImageDetail }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const routeId = initial.id.replace(/^sha256:/, "");
  const { data: image, error } = useQuery({ ...imageQuery(envId, routeId), initialData: initial });
  const manage = useHostChange("resources:manage", envId);
  const pull = useHostChange("images:pull", envId);
  const [removing, setRemoving] = useState(false);
  const [force, setForce] = useState(false);
  const [pulling, setPulling] = useState(false);
  const name = imageDisplayName(image);
  const back = `/env/${envId}/images`;

  if (isGone(error)) return <GoneNotice what="image" name={name} backHref={back} back="images" />;

  const root = !image.user || image.user === "0" || image.user === "root" || image.user.startsWith("0:") || image.user.startsWith("root:");
  return (
    <>
      <DetailHeader back="Images" backHref={back} title={image.dangling ? `<none> ${image.shortId}` : name} marker={image.isSelf ? "this Rampart" : null}>
        <ReadOnlyAgentNote envId={envId} permission="images:pull" />
        {pull.offered && image.tags[0] && (
          <Button variant="ghost" size="sm" disabled={!pull.allowed} title={pull.reason ?? undefined} onClick={() => setPulling(true)}>
            <ArrowDownToLineIcon data-icon="inline-start" />
            Pull again
          </Button>
        )}
        {manage.offered && (
          <Button
            variant="secondary"
            size="sm"
            disabled={image.isSelf || !manage.allowed}
            title={image.isSelf ? "This image runs Rampart itself" : (manage.reason ?? undefined)}
            onClick={() => {
              setForce(false);
              setRemoving(true);
            }}
          >
            <Trash2Icon data-icon="inline-start" />
            Remove…
          </Button>
        )}
      </DetailHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-3 text-xs text-muted-foreground">
          <span className="max-w-full truncate font-mono text-foreground" title={image.id}>
            {image.id}
          </span>
          <span className="tabular-nums">{formatSize(image.size)}</span>
          <span>
            created <RelativeTime iso={image.created} fallback="unknown" />
          </span>
          <span className="font-mono">
            {image.os}/{image.architecture}
          </span>
        </div>

        <Section title="Tags and digests">
          {image.tags.length === 0 && <Row label="Tags">{<Muted>None (dangling)</Muted>}</Row>}
          {image.tags.map((t) => (
            <Row key={t} label="Tag" mono>
              {t}
            </Row>
          ))}
          {image.digests.length === 0 && <Row label="Digest">{<Muted>None: built or loaded locally, never pushed or pulled</Muted>}</Row>}
          {image.digests.map((d) => (
            <Row key={d} label="Registry digest" mono>
              {d}
            </Row>
          ))}
        </Section>

        <Section title={`Used by (${image.usedBy.length})`}>
          <UsedByRows envId={envId} users={image.usedBy} empty="No containers use this image" />
        </Section>

        <Section title="Config">
          <Row label="User" mono>
            {root ? (
              <>
                {image.user || "root"} <Muted>(runs as root unless the container overrides it)</Muted>
              </>
            ) : (
              image.user
            )}
          </Row>
          <Row label="Exposed ports" mono>
            {image.exposedPorts.length ? image.exposedPorts.join(", ") : <Muted>None</Muted>}
          </Row>
          <Row label="Entrypoint" mono>
            {image.entrypoint.map((a) => a.value).join(" ") || <Muted>None</Muted>}
          </Row>
          <Row label="Command" mono>
            {image.command.map((a) => a.value).join(" ") || <Muted>None</Muted>}
          </Row>
          <Row label="Working dir" mono>
            {image.workingDir || <Muted>/</Muted>}
          </Row>
        </Section>

        <Section title={`Environment (${image.env.length})`}>
          <RedactedRows items={image.env} empty="No environment variables" />
        </Section>

        <Section title={`Labels (${image.labels.length})`}>
          <RedactedRows items={image.labels} empty="No labels" />
        </Section>

        <Section title={`History (${image.history.length} layers)`}>
          {image.history.map((h, i) => (
            <div key={i} className="grid min-h-10 grid-cols-[6rem_5rem_minmax(0,1fr)] items-center gap-4 border-b border-row-divider px-4 py-2 text-xs">
              <span className="text-muted-foreground">
                <RelativeTime iso={h.created} fallback="—" />
              </span>
              <span className="font-mono tabular-nums text-muted-foreground">{formatSize(h.size)}</span>
              <span className="min-w-0 font-mono break-all text-foreground">
                {h.createdBy.value.replace(/^\/bin\/sh -c (#\(nop\) )?/, "") || <Muted>(empty)</Muted>}
                {h.createdBy.redacted && <Muted> · redacted</Muted>}
              </span>
            </div>
          ))}
        </Section>
      </div>

      {removing && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setRemoving(false)}
          title={`Remove ${name}?`}
          description={
            image.tags.length > 1
              ? `It has ${image.tags.length} tags (${image.tags.join(", ")}). Without force, Docker refuses to remove an image with several tags.`
              : "The image is deleted from this host. It can be pulled again if it came from a registry."
          }
          confirmName={name}
          actionLabel="Remove image"
          onConfirm={async (confirmName) => {
            await resourceApi.removeImage(envId, image.id.replace(/^sha256:/, ""), { confirmName, ...(force ? { force } : {}) });
            toast.add({ type: "success", title: `${name} removed` });
            queryClient.removeQueries({ queryKey: resourceKeys.detail(envId, "images", routeId) });
            void queryClient.invalidateQueries({ queryKey: resourceKeys.list(envId, "images") });
            router.push(back);
          }}
        >
          <Field orientation="horizontal">
            <Checkbox id="remove-force" checked={force} onCheckedChange={(v) => setForce(v === true)} />
            <FieldLabel htmlFor="remove-force" className="font-normal">
              Force: remove every tag, even if stopped containers use it
            </FieldLabel>
          </Field>
        </ConfirmDestructiveDialog>
      )}
      <PullDialog envId={envId} open={pulling} onOpenChange={setPulling} initialRef={image.tags[0] ?? ""} />
    </>
  );
}
