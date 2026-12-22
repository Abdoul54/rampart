"use client";

import { Button } from "@rampart/ui/components/button";
import { XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TwoFactorSetup } from "@/components/account/two-factor-setup";
import { Logo } from "@/components/brand/logo";
import { authClient } from "@/lib/auth-client";
import { useNotice } from "@/lib/notices";
import { useMe } from "@/lib/permissions";

/** Grace period running: a quiet strip at the top of the main panel. */
export function TwoFactorBanner() {
  const { twoFactor } = useMe();
  if (twoFactor.enabled || !twoFactor.enrolBy || twoFactor.blocked) return null;
  const by = new Date(twoFactor.enrolBy).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center justify-between gap-4 border-b border-row-divider px-4 py-1.5 text-xs touch:min-h-11 text-muted-foreground">
      <span>
        Two-factor authentication is required for your account. Set it up by <span className="text-foreground">{by}</span>, or you&apos;ll only be able to set it up.
      </span>
      <Link href="/settings/account?enrol=1" className="shrink-0 text-foreground underline-offset-4 hover:underline">
        Set up now
      </Link>
    </div>
  );
}

/**
 * After an upgrade to 0.8, once, for the admins who can change it: requiring
 * 2FA is now a choice, and this install's was kept on.
 */
export function TwoFactorOptionalNote() {
  const note = useNotice("2fa_optional");
  if (!note.open) return null;
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center justify-between gap-4 border-b border-row-divider px-4 py-1.5 text-xs touch:min-h-11 text-muted-foreground">
      <span>
        Requiring two-factor authentication is now optional. This Rampart still requires it for admins, as before. You can change that in{" "}
        <Link href="/settings/users" className="text-foreground underline decoration-primary underline-offset-4 hover:decoration-2">
          Users
        </Link>
        .
      </span>
      <Button variant="ghost" size="xs" onClick={note.dismiss} aria-label="Dismiss the note about two-factor authentication">
        <XIcon data-icon="inline-start" />
        Dismiss
      </Button>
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
            Your account must use an authenticator app on this Rampart, and the grace period is over. Set it up to continue.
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
