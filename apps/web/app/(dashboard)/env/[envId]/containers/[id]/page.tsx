import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ContainerDetailView } from "@/components/containers/detail";
import { parseContainerTab } from "@/lib/container-tabs";
import { getContainer } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; id: string }> }): Promise<Metadata> {
  const { envId, id } = await params;
  const container = await getContainer(envId, id);
  return { title: container?.name ?? "Container" };
}

export default async function ContainerPage({
  params,
  searchParams,
}: {
  params: Promise<{ envId: string; id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const [{ envId, id }, { tab }] = await Promise.all([params, searchParams]);
  const container = await getContainer(envId, id);
  if (!container) notFound();
  return <ContainerDetailView envId={envId} initial={container} initialTab={parseContainerTab(tab)} />;
}
