import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ScannerSettings } from "@/components/vulnerabilities/scanner-settings";
import { getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Scanner" };

export default async function ScannerSettingsPage() {
  const me = await getMe();
  // The status route needs a global scans:read grant (the API enforces it too).
  if (!me?.permissions.includes("scans:read")) notFound();
  return <ScannerSettings canUpdate={me.permissions.includes("scans:run")} />;
}
