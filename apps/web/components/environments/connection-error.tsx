import type { HealthSnapshot } from "@bulkhead/shared";
import { Alert, AlertDescription, AlertTitle } from "@bulkhead/ui/components/alert";
import { CONNECTION_ERROR_LABEL } from "@/lib/environments";

/**
 * Why a connection failed. Admins also get the raw error (the API only sends
 * it to them) and, for permission errors, how to fix it.
 */
export function ConnectionError({ error, showHint }: { error: NonNullable<HealthSnapshot["error"]>; showHint: boolean }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{CONNECTION_ERROR_LABEL[error.code]}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        {error.message && <span className="font-mono text-xs break-all">{error.message}</span>}
        {showHint && error.code === "permission_denied" && (
          <span className="text-muted-foreground">
            Bulkhead isn&apos;t allowed to talk to this Docker endpoint. Either add the user running
            Bulkhead to the <span className="font-mono">docker</span> group; for rootless Docker,
            point it at <span className="font-mono">unix:///run/user/&lt;uid&gt;/docker.sock</span>;
            or (recommended) connect through a socket proxy such as{" "}
            <span className="font-mono">tecnativa/docker-socket-proxy</span> at{" "}
            <span className="font-mono">tcp://socket-proxy:2375</span>. If you already use the
            proxy, enable <span className="font-mono">INFO=1</span> and{" "}
            <span className="font-mono">VERSION=1</span> on it.
          </span>
        )}
      </AlertDescription>
    </Alert>
  );
}
