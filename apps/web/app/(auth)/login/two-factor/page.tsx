import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthHeading } from "@/components/auth/auth-heading";
import { TwoFactorForm } from "@/components/auth/two-factor-form";
import { getMe } from "@/lib/session";

export const metadata: Metadata = { title: "Two-factor authentication" };

export default async function TwoFactorPage() {
  if (await getMe()) redirect("/");
  return (
    <>
      <AuthHeading title="Two-factor authentication" description="Enter the code from your authenticator app." />
      <TwoFactorForm />
    </>
  );
}
