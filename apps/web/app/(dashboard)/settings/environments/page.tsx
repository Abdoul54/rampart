import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EnvironmentSettings } from "@/components/environments/settings";
import { getEnvironments, getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Environments" };

export default async function EnvironmentSettingsPage() {
  const [me, environments] = await Promise.all([getMe(), getEnvironments()]);
  // The API enforces this too; hide the page from everyone else.
  if (!me?.permissions.includes("environments:manage")) notFound();
  return <EnvironmentSettings initial={environments} />;
}
