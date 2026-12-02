import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { VolumeDetailView } from "@/components/resources/volume-detail";
import { getVolume } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; name: string }> }): Promise<Metadata> {
  const { name } = await params;
  return { title: decodeURIComponent(name).slice(0, 40) };
}

export default async function VolumePage({ params }: { params: Promise<{ envId: string; name: string }> }) {
  const { envId, name } = await params;
  const volume = await getVolume(envId, decodeURIComponent(name));
  if (!volume) notFound();
  return <VolumeDetailView envId={envId} initial={volume} />;
}
