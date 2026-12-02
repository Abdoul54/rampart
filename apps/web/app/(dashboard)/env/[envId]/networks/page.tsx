import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NetworksList } from "@/components/resources/networks-list";
import { ResourcesUnavailable } from "@/components/resources/unavailable";
import { getEnvironment, getNetworks } from "@/lib/session";

export const metadata: Metadata = { title: "Networks" };

export default async function NetworksPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const [env, networks] = await Promise.all([getEnvironment(envId), getNetworks(envId)]);
  if (!env) notFound();
  if (!networks) return <ResourcesUnavailable title="Networks" what="networks" />;
  return <NetworksList envId={envId} envName={env.name} initial={networks} />;
}
