import type {
  CreateChannelInput,
  CreatedChannel,
  DeliveryStatus,
  NotificationChannelView,
  NotificationDeliveryView,
  NotificationSettingsView,
  TestResult,
  UpdateChannelInput,
} from "@rampart/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api/client";
import { unwrap } from "./api/errors";

export const notificationKeys = {
  all: ["notifications"] as const,
  channels: () => [...notificationKeys.all, "channels"] as const,
  channel: (id: string) => [...notificationKeys.all, "channel", id] as const,
  deliveries: (id: string) => [...notificationKeys.all, "deliveries", id] as const,
  settings: () => [...notificationKeys.all, "settings"] as const,
};

const n = api.api.notifications;
const ch = () => n.channels[":id"];

export const channelsQuery = () =>
  queryOptions({
    queryKey: notificationKeys.channels(),
    queryFn: async (): Promise<NotificationChannelView[]> => (await unwrap(await n.channels.$get())).channels as NotificationChannelView[],
    refetchInterval: 30_000,
  });

export const channelQuery = (id: string) =>
  queryOptions({
    queryKey: notificationKeys.channel(id),
    queryFn: async (): Promise<NotificationChannelView> => (await unwrap(await ch().$get({ param: { id } }))).channel as NotificationChannelView,
    refetchInterval: 30_000,
  });

/** Still in flight: poll quickly until it settles. */
const IN_FLIGHT = new Set<DeliveryStatus>(["pending", "sending"]);

export const deliveriesQuery = (id: string) =>
  queryOptions({
    queryKey: notificationKeys.deliveries(id),
    queryFn: async (): Promise<NotificationDeliveryView[]> =>
      (await unwrap(await ch().deliveries.$get({ param: { id } }))).deliveries as NotificationDeliveryView[],
    refetchInterval: (query) => (query.state.data?.some((d) => IN_FLIGHT.has(d.status)) ? 3_000 : 30_000),
  });

export const notificationSettingsQuery = () =>
  queryOptions({
    queryKey: notificationKeys.settings(),
    queryFn: async (): Promise<NotificationSettingsView> => (await unwrap(await n.settings.$get())).settings as NotificationSettingsView,
    refetchInterval: 60_000,
  });

export const notificationApi = {
  create: async (input: CreateChannelInput): Promise<CreatedChannel> => (await unwrap(await n.channels.$post({ json: input }))) as CreatedChannel,
  update: async (id: string, patch: UpdateChannelInput): Promise<NotificationChannelView> =>
    (await unwrap(await ch().$patch({ param: { id }, json: patch }))).channel as NotificationChannelView,
  remove: async (id: string, confirmName: string) => unwrap(await ch().$delete({ param: { id }, json: { confirmName } })),
  resume: async (id: string): Promise<NotificationChannelView> => (await unwrap(await ch().resume.$post({ param: { id } }))).channel as NotificationChannelView,
  test: async (id: string): Promise<TestResult> => (await unwrap(await ch().test.$post({ param: { id } }))) as TestResult,
  updateSettings: async (privateHosts: string[]): Promise<NotificationSettingsView> =>
    (await unwrap(await n.settings.$put({ json: { privateHosts } }))).settings as NotificationSettingsView,
};

export const DELIVERY_STATUS_LABEL: Record<DeliveryStatus, string> = {
  collecting: "Collecting",
  pending: "Queued",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
};

/** Dot colour per delivery status: always shown next to its label. */
export const DELIVERY_STATUS_DOT: Record<DeliveryStatus, string> = {
  collecting: "bg-status-exited",
  pending: "bg-status-restarting",
  sending: "bg-status-restarting",
  sent: "bg-status-running",
  failed: "bg-severity-critical",
};

export const DIGEST_CHOICES = [
  { value: 0, label: "Send each event at once" },
  { value: 5, label: "Every 5 minutes" },
  { value: 15, label: "Every 15 minutes" },
  { value: 60, label: "Every hour" },
  { value: 240, label: "Every 4 hours" },
  { value: 1440, label: "Once a day" },
] as const;

export function digestLabel(minutes: number): string {
  return DIGEST_CHOICES.find((c) => c.value === minutes)?.label ?? `Every ${minutes} minutes`;
}
