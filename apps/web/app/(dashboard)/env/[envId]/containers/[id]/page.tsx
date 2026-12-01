import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ContainerDetailView } from "@/components/containers/detail";
import { getContainer } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; id: string }> }): Promise<Metadata> {
  const { envId, id } = await params;
  const container = await getContainer(envId, id);
  return { title: container?.name ?? "Container" };
}

export default async function ContainerPage({ params }: { params: Promise<{ envId: string; id: string }> }) {
  const { envId, id } = await params;
  const container = await getContainer(envId, id);
  if (!container) notFound();
  return <ContainerDetailView envId={envId} initial={container} />;
}
