import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NetworkDetailView } from "@/components/resources/network-detail";
import { getNetwork } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; id: string }> }): Promise<Metadata> {
  const { envId, id } = await params;
  return { title: (await getNetwork(envId, id))?.name ?? "Network" };
}

export default async function NetworkPage({ params }: { params: Promise<{ envId: string; id: string }> }) {
  const { envId, id } = await params;
  const network = await getNetwork(envId, id);
  if (!network) notFound();
  return <NetworkDetailView envId={envId} initial={network} />;
}
