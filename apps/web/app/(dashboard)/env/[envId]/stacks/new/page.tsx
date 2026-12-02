import { can } from "@bulkhead/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { NewStackForm } from "@/components/stacks/new-stack";
import { getMe, getStacks, redirectToSignIn } from "@/lib/session";

export const metadata: Metadata = { title: "New stack" };

export default async function NewStackPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const me = (await getMe()) ?? (await redirectToSignIn());
  if (!can(me.roles, "stacks:manage", envId)) notFound();
  const data = await getStacks(envId);
  if (!data) notFound();
  return <NewStackForm envId={envId} composeAvailable={data.compose.available} />;
}
