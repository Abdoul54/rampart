import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AuditLog } from "@/components/audit/audit-log";
import { getEnvironments, getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Audit log" };

export default async function AuditPage() {
  const [me, environments] = await Promise.all([getMe(), getEnvironments()]);
  // The API enforces audit:read too; hide the page from everyone else.
  if (!me?.permissions.includes("audit:read")) notFound();
  return <AuditLog environments={environments.map((e) => ({ id: e.id, name: e.name }))} />;
}
