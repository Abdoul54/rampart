import { Providers } from "@/components/providers";
import { PausedChannelsBanner } from "@/components/shell/paused-channels-banner";
import { QuickTryBanner } from "@/components/shell/quick-try-banner";
import { ConnectionWatch, ReconnectingStrip } from "@/components/shell/reconnecting";
import { RouteTransition } from "@/components/shell/route-transition";
import { Sidebar } from "@/components/shell/sidebar";
import { TwoFactorBanner, TwoFactorRequired } from "@/components/shell/two-factor-gate";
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
    <Providers me={me}>
      <div className="flex h-dvh overflow-hidden">
        <Sidebar me={me} environments={environments} />
        <main className="my-2 mr-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-panel">
          <ReconnectingStrip />
          <QuickTryBanner />
          <TwoFactorBanner />
          <PausedChannelsBanner />
          <RouteTransition>{children}</RouteTransition>
        </main>
      </div>
      <ConnectionWatch />
    </Providers>
  );
}
