import type { NotificationChannelView } from "@rampart/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ChannelEditor } from "@/components/notifications/channel-editor";
import { getEnvironments, getNotificationChannel } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ channelId: string }> }): Promise<Metadata> {
  const channel = await getNotificationChannel((await params).channelId);
  return { title: channel ? channel.name : "Notification channel" };
}

export default async function ChannelPage({ params }: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await params;
  const [channel, environments] = await Promise.all([getNotificationChannel(channelId), getEnvironments()]);
  if (!channel) notFound();
  return (
    <ChannelEditor
      key={channel.id}
      mode={{ kind: "edit", channel: channel as NotificationChannelView }}
      environments={environments.map((e) => ({ id: e.id, name: e.name }))}
    />
  );
}
