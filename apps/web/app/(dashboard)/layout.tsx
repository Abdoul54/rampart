import { Providers } from "@/components/providers";
import { PausedChannelsBanner } from "@/components/shell/paused-channels-banner";
import { QuickTryBanner } from "@/components/shell/quick-try-banner";
import { ConnectionWatch, ReconnectingStrip } from "@/components/shell/reconnecting";
import { MobileNavProvider } from "@/components/shell/mobile-nav";
import { RouteTransition } from "@/components/shell/route-transition";
import { SessionWatch } from "@/components/shell/session-watch";
import { Sidebar } from "@/components/shell/sidebar";
import { TwoFactorBanner, TwoFactorOptionalNote, TwoFactorRequired } from "@/components/shell/two-factor-gate";
import { getEnvironments, getMe, redirectToSignIn } from "@/lib/session";

export default async function DashboardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Authoritative check: the API validates the session on every call too.
  const me = (await getMe()) ?? (await redirectToSignIn());
  // Required 2FA, grace period over: the API only allows enrolment, so show only that.
  if (me.twoFactor.blocked) {
    return (
      <Providers me={me}>
        <TwoFactorRequired />
      </Providers>
    );
  }
  const environments = await getEnvironments();

  return (
    <Providers me={me} environments={environments}>
      <MobileNavProvider>
        <div className="flex h-dvh overflow-hidden">
          <Sidebar me={me} environments={environments} />
          {/* The slab: thick glass, inset from md up; below it, the whole screen. */}
          <main className="glass-slab md:glass-rim relative flex min-w-0 flex-1 flex-col overflow-hidden md:my-2 md:mr-2 md:rounded-xl">
            <ReconnectingStrip />
            <QuickTryBanner />
            <TwoFactorBanner />
            <TwoFactorOptionalNote />
            <PausedChannelsBanner />
            <RouteTransition>{children}</RouteTransition>
          </main>
        </div>
      </MobileNavProvider>
      <SessionWatch />
      <ConnectionWatch />
    </Providers>
  );
}
