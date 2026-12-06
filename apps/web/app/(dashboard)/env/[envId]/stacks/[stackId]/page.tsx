import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StackDetailView } from "@/components/stacks/detail";
import { getStack } from "@/lib/session";
import { parseStackTab } from "@/lib/stack-tabs";

export async function generateMetadata({ params }: { params: Promise<{ envId: string; stackId: string }> }): Promise<Metadata> {
  const { envId, stackId } = await params;
  const stack = await getStack(envId, stackId);
  return { title: stack?.name ?? "Stack" };
}

export default async function StackPage({
  params,
  searchParams,
}: {
  params: Promise<{ envId: string; stackId: string }>;
  searchParams: Promise<{ tab?: string | string[]; job?: string | string[] }>;
}) {
  const [{ envId, stackId }, { tab, job }] = await Promise.all([params, searchParams]);
  const stack = await getStack(envId, stackId);
  if (!stack) notFound();
  return <StackDetailView envId={envId} initial={stack} initialTab={parseStackTab(tab)} initialJob={typeof job === "string" ? job : null} />;
}
