import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ResourcesUnavailable } from "@/components/resources/unavailable";
import { VolumesList } from "@/components/resources/volumes-list";
import { getEnvironment, getVolumes } from "@/lib/session";

export const metadata: Metadata = { title: "Volumes" };

export default async function VolumesPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const [env, volumes] = await Promise.all([getEnvironment(envId), getVolumes(envId)]);
  if (!env) notFound();
  if (!volumes) return <ResourcesUnavailable title="Volumes" what="volumes" />;
  return <VolumesList envId={envId} envName={env.name} initial={volumes} />;
}
