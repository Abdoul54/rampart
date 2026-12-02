import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ImagesList } from "@/components/resources/images-list";
import { ResourcesUnavailable } from "@/components/resources/unavailable";
import { getEnvironment, getImages } from "@/lib/session";

export const metadata: Metadata = { title: "Images" };

export default async function ImagesPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const [env, images] = await Promise.all([getEnvironment(envId), getImages(envId)]);
  if (!env) notFound();
  if (!images) return <ResourcesUnavailable title="Images" what="images" />;
  return <ImagesList envId={envId} envName={env.name} initial={images} />;
}
