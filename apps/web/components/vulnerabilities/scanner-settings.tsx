"use client";

import type { TrivyDbStatus } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Spinner } from "@rampart/ui/components/spinner";
import { toast } from "@rampart/ui/components/toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { RelativeTime } from "@/components/relative-time";
import { Muted, Row, Section } from "@/components/resources/detail-parts";
import { PageHeader } from "@/components/shell/page-header";
import { ApiRequestError } from "@/lib/api/errors";
import {
  scannerStatusQuery,
  TRIGGER_LABEL,
  vulnApi,
  vulnKeys,
} from "@/lib/vulnerabilities";
import { reportError } from "@/lib/report-error";
import { sentence } from "@/lib/words";
import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";

const DB_STATE: Record<TrivyDbStatus["state"], string> = {
  ok: "Ready",
  missing: "Not downloaded",
  updating: "Updating…",
  error: "Update failed",
};

function DbRows({ db, label }: { db: TrivyDbStatus; label: string }) {
  return (
    <>
      <Row label={label}>
        {db.state === "error" ? (
          <ErrorText as="span">{DB_STATE[db.state]}</ErrorText>
        ) : db.state === "missing" ? (
          <WarningText as="span">{DB_STATE[db.state]}</WarningText>
        ) : (
          <span>{DB_STATE[db.state]}</span>
        )}
        {db.state === "updating" && <Spinner className="ml-2 inline size-3" />}
      </Row>
      <Row label="Built">
        {db.updatedAt ? (
          <span>
            {new Date(db.updatedAt).toLocaleString()}{" "}
            <Muted>
              (<RelativeTime iso={db.updatedAt} />)
            </Muted>
          </span>
        ) : (
          <Muted>—</Muted>
        )}
      </Row>
      <Row label="Downloaded">
        {db.downloadedAt ? (
          <RelativeTime iso={db.downloadedAt} />
        ) : (
          <Muted>—</Muted>
        )}
      </Row>
      {db.lastAttemptAt && (
        <Row label="Last update attempt">
          <RelativeTime iso={db.lastAttemptAt} />
        </Row>
      )}
      {db.error && (
        <Row label="Error" mono>
          <ErrorText as="span">{db.error}</ErrorText>
        </Row>
      )}
    </>
  );
}

export function ScannerSettings({ canUpdate }: { canUpdate: boolean }) {
  const queryClient = useQueryClient();
  const { data, isPending, error } = useQuery(scannerStatusQuery());
  const [updating, setUpdating] = useState(false);

  async function updateDb() {
    setUpdating(true);
    try {
      const status = await vulnApi.updateDb();
      queryClient.setQueryData(vulnKeys.scanner, status);
      toast.add({
        type: "success",
        title: "Vulnerability DB updated",
        description: status.db.updatedAt
          ? `Built ${new Date(status.db.updatedAt).toLocaleString()}.`
          : undefined,
      });
    } catch (e) {
      reportError("Update failed", e, e instanceof ApiRequestError && e.status === 429 ? "Updated a moment ago: try again in a minute." : undefined);
      void queryClient.invalidateQueries({ queryKey: vulnKeys.scanner });
    } finally {
      setUpdating(false);
    }
  }

  return (
    <>
      <PageHeader title="Scanner">
        {canUpdate && data && !data.settings.skipDbUpdate && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void updateDb()}
            disabled={updating || data.db.state === "updating"}
          >
            {updating ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" />
            )}
            Update DB now
          </Button>
        )}
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        {isPending ? (
          <SkeletonRows label="Loading the scanner's status" rows={6} columns={2} />
        ) : error || !data ? (
          <ErrorText className="px-4 py-6 text-sm">
            Couldn&apos;t load the scanner status.
          </ErrorText>
        ) : (
          <>
            {data.unavailable && (
              <ErrorText className="border-b border-border px-4 py-2 text-xs">
                Scans can&apos;t run: {sentence(data.unavailable)}
              </ErrorText>
            )}
            <Section title="Trivy">
              <Row label="Version" mono>
                {data.trivy.version ?? (
                  <ErrorText as="span" className="font-sans">
                    Not installed
                  </ErrorText>
                )}
                {data.trivy.version &&
                  data.trivy.version !== data.trivy.expectedVersion && (
                    <WarningText as="span" className="ml-2 font-sans">
                      Rampart pins {data.trivy.expectedVersion}
                    </WarningText>
                  )}
              </Row>
              <Row label="Binary" mono>
                {data.trivy.path}
              </Row>
              {data.trivy.error && (
                <Row label="Error">
                  <ErrorText as="span">{data.trivy.error}</ErrorText>
                </Row>
              )}
            </Section>
            <Section title="Vulnerability database">
              <DbRows db={data.db} label="Status" />
              <Row label="Repository" mono>
                {data.settings.dbRepository ?? (
                  <span className="font-sans text-muted-foreground">
                    Trivy default (mirror.gcr.io, ghcr.io)
                  </span>
                )}
              </Row>
            </Section>
            <Section title="Java database">
              {data.javaDb.needed || data.javaDb.updatedAt ? (
                <>
                  <DbRows db={data.javaDb} label="Status" />
                  <Row label="Repository" mono>
                    {data.settings.javaDbRepository ?? (
                      <span className="font-sans text-muted-foreground">
                        Trivy default
                      </span>
                    )}
                  </Row>
                </>
              ) : (
                <Row label="Status">
                  <Muted>
                    Not needed yet: downloaded the first time an image contains
                    Java archives
                  </Muted>
                </Row>
              )}
            </Section>
            <Section title="Settings">
              <Row label="Concurrent scans">{data.settings.concurrency}</Row>
              <Row label="Timeout per scan">
                {data.settings.timeoutMinutes} min
              </Row>
              <Row label="Offline scan">
                {data.settings.offlineScan
                  ? "On: no lookups to package registries during scans"
                  : "Off"}
              </Row>
              <Row label="DB updates">
                {data.settings.skipDbUpdate
                  ? "Off (TRIVY_SKIP_DB_UPDATE): provide the DB yourself"
                  : "Automatic"}
              </Row>
              <Row label="Change these">
                <Muted>
                  Environment variables on the API: SCAN_CONCURRENCY,
                  SCAN_TIMEOUT_MINUTES, TRIVY_OFFLINE_SCAN,
                  TRIVY_SKIP_DB_UPDATE, TRIVY_DB_REPOSITORY,
                  TRIVY_JAVA_DB_REPOSITORY
                </Muted>
              </Row>
            </Section>
            <Section
              title={`Queue (${data.queue.running.length} running, ${data.queue.queued.length} waiting)`}
            >
              {data.queue.running.length + data.queue.queued.length === 0 && (
                <Row label="Idle">
                  <Muted>Nothing to scan</Muted>
                </Row>
              )}
              {data.queue.running.map((q) => (
                <Row key={q.scanId} label="Scanning" mono>
                  {q.imageRef ?? q.imageId.slice(7, 19)}{" "}
                  <Muted>
                    · {TRIGGER_LABEL[q.trigger]} · started{" "}
                    <RelativeTime iso={q.startedAt} />
                  </Muted>
                </Row>
              ))}
              {data.queue.queued.map((q, i) => (
                <Row key={q.scanId} label={`Waiting #${i + 1}`} mono>
                  {q.imageRef ?? q.imageId.slice(7, 19)}{" "}
                  <Muted>
                    · {TRIGGER_LABEL[q.trigger]}
                    {q.waitingFor && ` · waiting for the agent of ${q.waitingFor}`}
                  </Muted>
                </Row>
              ))}
            </Section>
          </>
        )}
      </div>
    </>
  );
}
