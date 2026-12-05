import type { DeliveryStatus, NotificationChannelView } from "@rampart/shared";
import { cn } from "@rampart/ui/lib/utils";
import { DELIVERY_STATUS_DOT, DELIVERY_STATUS_LABEL } from "@/lib/notifications";

function Dot({ className }: { className: string }) {
  return <span aria-hidden="true" className={cn("inline-block size-2 shrink-0 rounded-full", className)} />;
}

/** Dot and label: colour is never the only signal. */
export function DeliveryStatusLabel({ status, className }: { status: DeliveryStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <Dot className={DELIVERY_STATUS_DOT[status]} />
      {DELIVERY_STATUS_LABEL[status]}
    </span>
  );
}

export type ChannelState = "active" | "paused" | "disabled";

export const channelState = (c: NotificationChannelView): ChannelState => (c.paused ? "paused" : c.enabled ? "active" : "disabled");

const STATE_DOT: Record<ChannelState, string> = { active: "bg-status-running", paused: "bg-status-restarting", disabled: "bg-status-exited" };
const STATE_LABEL: Record<ChannelState, string> = { active: "Active", paused: "Paused", disabled: "Off" };

export function ChannelStateLabel({ channel, className }: { channel: NotificationChannelView; className?: string }) {
  const state = channelState(channel);
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <Dot className={STATE_DOT[state]} />
      {STATE_LABEL[state]}
    </span>
  );
}

export function Section({ title, children, actions, id }: { title: string; children: React.ReactNode; actions?: React.ReactNode; id?: string }) {
  return (
    <section aria-label={title} id={id} className="border-b border-border">
      <div className="flex h-8 items-center justify-between bg-group-header px-4">
        <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
