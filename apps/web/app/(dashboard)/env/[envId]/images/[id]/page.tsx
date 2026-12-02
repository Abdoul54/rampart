import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ImageDetailView } from "@/components/resources/image-detail";
import { getImage } from "@/lib/session";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; id: string }> }): Promise<Metadata> {
  const { envId, id } = await params;
  const image = await getImage(envId, id);
  return { title: image?.tags[0] ?? image?.shortId ?? "Image" };
}

export default async function ImagePage({ params }: { params: Promise<{ envId: string; id: string }> }) {
  const { envId, id } = await params;
  const image = await getImage(envId, id);
  if (!image) notFound();
  return <ImageDetailView envId={envId} initial={image} />;
}
