import type { Metadata } from "next";
import { PoliciesSettings } from "@/components/policies/policies-settings";
import { getEnvironments } from "@/lib/session";

export const metadata: Metadata = { title: "Policies" };

/** Everyone signed in reads policies (they say what gates their deploys); the API decides who writes. */
export default async function PoliciesPage() {
  const environments = await getEnvironments();
  return <PoliciesSettings environments={environments.map((e) => ({ id: e.id, name: e.name }))} />;
}
