"use client";

import { type ImagePullJob, parseImageRef } from "@rampart/shared";
import { Button } from "@rampart/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@rampart/ui/components/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@rampart/ui/components/field";
import { Input } from "@rampart/ui/components/input";
import { Spinner } from "@rampart/ui/components/spinner";
import { ErrorText, WarningText } from "@rampart/ui/components/notice-text";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { JobOutput } from "@/components/jobs/job-output";
import { ApiRequestError } from "@/lib/api/errors";
import { resourceApi, resourceKeys } from "@/lib/resources";

function PullStatus({ status }: { status: string }) {
  if (status === "running") return <span>Pulling…</span>;
  if (status === "succeeded") return <span>Pull done</span>;
  if (status === "interrupted") return <WarningText as="span">Pull interrupted</WarningText>;
  return <ErrorText as="span">Pull failed</ErrorText>;
}

/**
 * Pull an image by reference and follow its progress. The pull keeps going
 * in the background if the dialog is closed; its output stays available.
 */
export function PullDialog({
  envId,
  open,
  onOpenChange,
  initialRef = "",
  follow,
}: {
  envId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialRef?: string;
  /** Show this (already started) pull's output instead of the form. */
  follow?: ImagePullJob | null;
}) {
  const queryClient = useQueryClient();
  const [ref, setRef] = useState(initialRef);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [started, setStarted] = useState<ImagePullJob | null>(null);
  const job = started ?? follow ?? null;
  const parsed = parseImageRef(ref);

  // Reset whenever it opens.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setRef(initialRef);
      setError(null);
      setStarted(null);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!parsed) {
      setError("Not a valid image reference, e.g. nginx:1.27 or ghcr.io/org/app:2.1");
      return;
    }
    setPending(true);
    setError(null);
    try {
      setStarted(await resourceApi.pull(envId, ref.trim()));
      void queryClient.invalidateQueries({ queryKey: resourceKeys.pulls(envId) });
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Couldn't start the pull");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{job ? <span className="font-mono">{job.ref}</span> : "Pull image"}</DialogTitle>
          <DialogDescription>
            {job
              ? "Pulling continues in the background if you close this."
              : "From Docker Hub or any registry that allows anonymous pulls. Private registries need credentials, which Rampart doesn't store yet."}
          </DialogDescription>
        </DialogHeader>
        {job ? (
          <>
            <div className="-mx-4 border-y border-border">
              <JobOutput
                key={job.id}
                path={`/ws/environments/${envId}/images/pulls/${job.id}/output`}
                label="Pull output"
                status={(j) => <PullStatus status={j.status} />}
                onFinished={() => {
                  void queryClient.invalidateQueries({ queryKey: resourceKeys.all(envId, "images") });
                }}
                className="h-72"
              />
            </div>
            <DialogFooter>
              <Button
                variant="ghost"
                onClick={() => {
                  setStarted(null);
                  setRef("");
                }}
              >
                Pull another
              </Button>
              <Button onClick={() => onOpenChange(false)}>Close</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Field data-invalid={Boolean(error)}>
              <FieldLabel htmlFor="pull-ref">Image</FieldLabel>
              <Input
                id="pull-ref"
                value={ref}
                onChange={(e) => {
                  setRef(e.target.value);
                  setError(null);
                }}
                placeholder="nginx:1.27-alpine"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                className="font-mono"
              />
              {error ? (
                <FieldError>{error}</FieldError>
              ) : (
                <FieldDescription>
                  {parsed?.implicitLatest ? (
                    <>
                      No tag: pulls <span className="font-mono">{parsed.display}</span>. Pin a version to know what you run.
                    </>
                  ) : parsed ? (
                    <>
                      Pulls <span className="font-mono">{parsed.display}</span>
                    </>
                  ) : (
                    "name:tag, registry/name:tag or name@sha256:digest"
                  )}
                </FieldDescription>
              )}
            </Field>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !ref.trim()}>
                {pending && <Spinner data-icon="inline-start" />}
                Pull
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
