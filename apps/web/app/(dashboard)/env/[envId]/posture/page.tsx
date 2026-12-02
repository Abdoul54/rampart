import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PostureView } from "@/components/posture/posture-view";
import { getEnvironment } from "@/lib/session";

export const metadata: Metadata = { title: "Posture" };

export default async function PosturePage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const env = await getEnvironment(envId);
  if (!env) notFound();
  return <PostureView envId={envId} />;
}
