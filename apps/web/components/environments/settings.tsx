"use client";

import type { EnvironmentView } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { ConfirmDestructiveDialog } from "@rampart/ui/components/confirm-destructive-dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@rampart/ui/components/empty";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PencilIcon, PlusIcon, ServerIcon, Trash2Icon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { PageHeader } from "@/components/shell/page-header";
import { environmentApi, environmentKeys, environmentsQuery } from "@/lib/environments";
import { ConnectionError } from "./connection-error";
import { EnvironmentFormDialog } from "./environment-form-dialog";
import { EnvironmentStatusLabel } from "./status";

type Dialog = { kind: "add" } | { kind: "edit"; env: EnvironmentView } | { kind: "delete"; env: EnvironmentView } | null;

export function EnvironmentSettings({ initial }: { initial: EnvironmentView[] }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: environments } = useQuery({ ...environmentsQuery(), initialData: initial });
  const [dialog, setDialog] = useState<Dialog>(null);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: environmentKeys.all });
    router.refresh(); // server components (sidebar, redirects) see the change too
  };

  return (
    <>
      <PageHeader title="Environments">
        <Button size="sm" onClick={() => setDialog({ kind: "add" })}>
          <PlusIcon data-icon="inline-start" />
          Add environment
        </Button>
      </PageHeader>

      {environments.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyTitle>No environments yet</EmptyTitle>
              <EmptyDescription>
                Add the Docker Engine Rampart should manage. &ldquo;Detect local Docker&rdquo; tries
                this server&apos;s own Docker first.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" onClick={() => setDialog({ kind: "add" })}>
                Add environment
              </Button>
            </EmptyContent>
          </Empty>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <div className="flex h-8 items-center bg-group-header px-4 text-xs font-medium text-muted-foreground">
            {environments.length} {environments.length === 1 ? "environment" : "environments"}
          </div>
          <ul>
            {environments.map((env) => (
              <li key={env.id} className="border-b border-border">
                <div className="flex h-10 touch:h-11 items-center gap-4 px-4 text-sm">
                  <Link href={`/env/${env.id}`} className="w-40 shrink-0 truncate font-mono text-xs text-foreground hover:underline">
                    {env.name}
                  </Link>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{env.endpoint}</span>
                  <EnvironmentStatusLabel status={env.status} className="w-36 shrink-0" />
                  <span className="w-32 shrink-0 text-xs text-muted-foreground">
                    Seen <RelativeTime iso={env.lastSeenAt} />
                  </span>
                  <div className="flex shrink-0 gap-1">
                    <Button variant="ghost" size="icon-sm" aria-label={`Edit ${env.name}`} onClick={() => setDialog({ kind: "edit", env })}>
                      <PencilIcon />
                    </Button>
                    <Button variant="ghost" size="icon-sm" aria-label={`Delete ${env.name}`} onClick={() => setDialog({ kind: "delete", env })}>
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>
                {env.status === "offline" && env.health?.error && (
                  <div className="px-4 pb-3">
                    <ConnectionError error={env.health.error} showHint />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <EnvironmentFormDialog
        open={dialog?.kind === "add" || dialog?.kind === "edit"}
        onOpenChange={(open) => !open && setDialog(null)}
        {...(dialog?.kind === "edit" ? { environment: dialog.env } : {})}
        onSaved={() => void refresh()}
      />
      {dialog?.kind === "delete" && (
        <ConfirmDestructiveDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title={`Delete ${dialog.env.name}?`}
          description="Rampart forgets this environment and removes any roles scoped to it. Nothing on the Docker host changes: containers, images and volumes stay as they are."
          confirmName={dialog.env.name}
          actionLabel="Delete environment"
          onConfirm={async (typed) => {
            await environmentApi.remove(dialog.env.id, typed);
            await refresh();
          }}
        />
      )}
    </>
  );
}
