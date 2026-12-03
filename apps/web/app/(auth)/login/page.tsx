import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthHeading } from "@/components/auth/auth-heading";
import { LoginForm } from "@/components/auth/login-form";
import { getMe, getSetupStatus } from "@/lib/session";

export const metadata: Metadata = { title: "Log in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const notice = params.welcome ? "Your account is ready. Log in with your new password." : params.reset ? "Password changed. Log in with your new password." : undefined;
  const [{ needsSetup }, me] = await Promise.all([getSetupStatus(), getMe()]);
  if (needsSetup) redirect("/setup");
  if (me) redirect("/");

  return (
    <>
      <AuthHeading title="Log in to Bulkhead" />
      <LoginForm notice={notice} />
    </>
  );
}
