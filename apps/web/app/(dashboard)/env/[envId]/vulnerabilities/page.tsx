import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { VulnerabilitiesView } from "@/components/vulnerabilities/vulnerabilities-view";
import { getEnvironment } from "@/lib/session";

export const metadata: Metadata = { title: "Vulnerabilities" };

export default async function VulnerabilitiesPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const env = await getEnvironment(envId);
  if (!env) notFound();
  return <VulnerabilitiesView envId={envId} />;
}
