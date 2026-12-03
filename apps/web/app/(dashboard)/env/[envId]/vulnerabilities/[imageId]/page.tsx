import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ImageVulnsView } from "@/components/vulnerabilities/image-vulns";
import { getEnvironment } from "@/lib/session";

export const metadata: Metadata = { title: "Image vulnerabilities" };

export default async function ImageVulnerabilitiesPage({ params }: { params: Promise<{ envId: string; imageId: string }> }) {
  const { envId, imageId } = await params;
  // Image ids only: 64 hex characters, with or without the sha256: prefix.
  const hex = decodeURIComponent(imageId).replace(/^sha256:/, "");
  if (!/^[a-f0-9]{64}$/.test(hex)) notFound();
  const env = await getEnvironment(envId);
  if (!env) notFound();
  return <ImageVulnsView envId={envId} imageId={`sha256:${hex}`} />;
}
