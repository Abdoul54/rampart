import { CHANNEL_TYPES, type ChannelType } from "@rampart/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ChannelEditor } from "@/components/notifications/channel-editor";
import { ChannelTypePicker } from "@/components/notifications/type-picker";
import { getEnvironments, getMe } from "@/lib/session";

const isChannelType = (v: unknown): v is ChannelType => typeof v === "string" && (CHANNEL_TYPES as readonly string[]).includes(v);

export const metadata: Metadata = { title: "New notification channel" };

export default async function NewChannelPage({ searchParams }: { searchParams: Promise<{ type?: string | string[] }> }) {
  const [me, { type }] = await Promise.all([getMe(), searchParams]);
  if (!me?.permissions.includes("notifications:manage")) notFound();
  if (!isChannelType(type)) return <ChannelTypePicker />;
  const environments = await getEnvironments();
  return <ChannelEditor key={type} mode={{ kind: "new", type }} environments={environments.map((e) => ({ id: e.id, name: e.name }))} />;
}
