"use client";

import { Button } from "@rampart/ui/components/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TwoFactorSetup } from "@/components/account/two-factor-setup";
import { Logo } from "@/components/brand/logo";
import { authClient } from "@/lib/auth-client";
import { useMe } from "@/lib/permissions";

/** Grace period running: a quiet strip at the top of the main panel. */
export function TwoFactorBanner() {
  const { twoFactor } = useMe();
  if (twoFactor.enabled || !twoFactor.enrolBy || twoFactor.blocked) return null;
  const by = new Date(twoFactor.enrolBy).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center justify-between gap-4 border-b border-row-divider px-4 py-1.5 text-xs touch:min-h-11 text-muted-foreground">
      <span>
        Two-factor authentication is required for admins. Set it up by <span className="text-foreground">{by}</span>, or you&apos;ll only be able to set it up.
      </span>
      <Link href="/settings/account?enrol=1" className="shrink-0 text-foreground underline-offset-4 hover:underline">
        Set up now
      </Link>
    </div>
  );
}

/** Grace period over: nothing but enrolment (the API refuses everything else). */
export function TwoFactorRequired() {
  const router = useRouter();
  async function signOut() {
    await authClient.signOut();
    router.replace("/login");
    router.refresh();
  }
  return (
    <main className="flex min-h-dvh flex-col items-center px-6 pt-[14vh] pb-12">
      <div className="flex w-full max-w-[480px] flex-col gap-8">
        <Logo />
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-medium text-foreground">Set up two-factor authentication</h1>
          <p className="text-sm text-muted-foreground">
            Admins must use an authenticator app on this Rampart, and the grace period is over. Set it up to continue.
          </p>
        </div>
        <TwoFactorSetup onDone={() => router.refresh()} />
        <Button variant="ghost" size="sm" className="self-start" onClick={() => void signOut()}>
          Log out
        </Button>
      </div>
    </main>
  );
}
