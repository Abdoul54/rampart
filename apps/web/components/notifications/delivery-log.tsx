"use client";

import { NOTIFICATION_EVENTS, type NotificationDeliveryView } from "@rampart/shared";
import { Spinner } from "@rampart/ui/components/spinner";
import { cn } from "@rampart/ui/lib/utils";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useQuery } from "@tanstack/react-query";
import { RelativeTime } from "@/components/relative-time";
import { deliveriesQuery } from "@/lib/notifications";
import { DeliveryStatusLabel } from "./parts";

const features = tableFeatures({});
const col = createColumnHelper<typeof features, NotificationDeliveryView>();
const GRID = "grid-cols-[6rem_minmax(12rem,2fr)_7rem_4.5rem_4rem_minmax(10rem,2fr)]";

/** "Retrying in 2m" for a queued retry, else nothing. */
function NextAttempt({ d }: { d: NotificationDeliveryView }) {
  if (d.status !== "pending" || !d.nextAttemptAt || d.attempts === 0) return null;
  const s = Math.max(0, Math.round((new Date(d.nextAttemptAt).getTime() - Date.now()) / 1000));
  const when = s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
  return <span className="text-xs text-muted-foreground">retry in {when}</span>;
}

const columns = col.columns([
  col.accessor("createdAt", {
    header: "When",
    cell: (info) => (
      <span className="text-xs text-muted-foreground" title={info.getValue()}>
        <RelativeTime iso={info.getValue()} />
      </span>
    ),
  }),
  col.accessor("title", {
    header: "Message",
    cell: (info) => {
      const d = info.row.original;
      const types = d.eventTypes.map((t) => NOTIFICATION_EVENTS[t]?.label ?? t).join(", ");
      return (
        <span className="flex min-w-0 items-center gap-2" title={types}>
          {d.test && <span className="shrink-0 rounded-sm border border-border px-1 text-[11px] text-muted-foreground">Test</span>}
          <span className="truncate text-foreground">{info.getValue()}</span>
          {d.eventCount > 1 && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{d.eventCount} events</span>}
        </span>
      );
    },
  }),
  col.accessor("status", {
    header: "Status",
    cell: (info) => (
      <span className="flex min-w-0 flex-col">
        <DeliveryStatusLabel status={info.getValue()} />
        <NextAttempt d={info.row.original} />
      </span>
    ),
  }),
  col.accessor("responseStatus", {
    header: "Response",
    cell: (info) => <span className="font-mono text-xs text-muted-foreground tabular-nums">{info.getValue() ?? "—"}</span>,
  }),
  col.accessor("attempts", {
    header: "Tries",
    cell: (info) => <span className="text-xs text-muted-foreground tabular-nums">{info.getValue()}</span>,
  }),
  col.accessor("error", {
    header: "Error",
    cell: (info) => (
      <span className="truncate font-mono text-xs text-muted-foreground" title={info.getValue() ?? undefined}>
        {info.getValue() ?? ""}
      </span>
    ),
  }),
]);

/** The channel's last deliveries (newest first): status, HTTP response, error. */
export function DeliveryLog({ channelId }: { channelId: string }) {
  const { data, isPending } = useQuery(deliveriesQuery(channelId));
  const table = useTable({ features, columns, data: data ?? [], getRowId: (d) => d.id });
  if (isPending) {
    return (
      <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
        <Spinner /> Loading…
      </div>
    );
  }
  if (!data?.length) return <p className="px-4 py-3 text-sm text-muted-foreground">Nothing sent yet. Send a test to check the settings.</p>;
  return (
    <div role="grid" aria-label="Delivery log" aria-rowcount={data.length}>
      <div role="row" className={cn("grid h-8 items-center gap-3 border-b border-border px-4 text-xs text-muted-foreground", GRID)}>
        {table.getHeaderGroups()[0]?.headers.map((header) => (
          <div key={header.id} role="columnheader">
            <table.FlexRender header={header} />
          </div>
        ))}
      </div>
      {table.getRowModel().rows.map((row) => (
        <div key={row.id} role="row" className={cn("grid min-h-10 items-center gap-3 border-b border-row-divider px-4 py-1 text-sm", GRID)}>
          {row.getAllCells().map((cell) => (
            <div key={cell.id} role="gridcell" className="flex min-w-0 items-center">
              <table.FlexRender cell={cell} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
