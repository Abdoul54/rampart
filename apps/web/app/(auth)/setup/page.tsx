import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthHeading } from "@/components/auth/auth-heading";
import { SetupForm } from "@/components/auth/setup-form";
import { getSetupStatus } from "@/lib/session";

export const metadata: Metadata = { title: "Set up" };

export default async function SetupPage() {
  const { needsSetup } = await getSetupStatus();
  // Setup is a one-time flow: once an admin exists, this page is gone.
  if (!needsSetup) redirect("/login");

  return (
    <>
      <AuthHeading
        title="Set up Rampart"
        description="Create the first admin account. Open the setup link from Rampart's logs (docker logs rampart), or paste its token."
      />
      <SetupForm />
    </>
  );
}
