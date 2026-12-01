import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EnvironmentOverview } from "@/components/environments/overview";
import { getEnvironment, getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Overview" };

export default async function OverviewPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const [environment, me] = await Promise.all([getEnvironment(envId), getMe()]);
  if (!environment || !me) notFound();
  return (
    <EnvironmentOverview
      initial={environment}
      canManage={me.permissions.includes("environments:manage")}
    />
  );
}
