import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NotificationsSettings } from "@/components/notifications/notifications-settings";
import { getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Notifications" };

export default async function NotificationsPage() {
  const me = await getMe();
  // Global admins only (the API enforces notifications:manage too).
  if (!me?.permissions.includes("notifications:manage")) notFound();
  return <NotificationsSettings />;
}
