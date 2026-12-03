import type { Settings, UserSummary } from "@bulkhead/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { UsersList } from "@/components/users/users-list";
import { getSettings, getUsers } from "@/lib/session";

export const metadata: Metadata = { title: "Users" };

export default async function UsersPage() {
  const [users, settings] = await Promise.all([getUsers(), getSettings()]);
  // The API enforces users:read too; hide the page from everyone else.
  if (!users || !settings) notFound();
  return <UsersList initial={users as UserSummary[]} settings={settings as Settings} />;
}
