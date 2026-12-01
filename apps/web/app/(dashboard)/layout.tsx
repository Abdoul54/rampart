import { redirect } from "next/navigation";
import { Sidebar } from "@/components/shell/sidebar";
import { getMe, getSetupStatus } from "@/lib/session";

export default async function DashboardLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Authoritative check: the API validates the session on every call too.
  const me = await getMe();
  if (!me) {
    const { needsSetup } = await getSetupStatus();
    redirect(needsSetup ? "/setup" : "/login");
  }

  return (
    <div className="flex h-dvh overflow-hidden">
      <Sidebar me={me} />
      <main className="my-2 mr-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-panel">
        {children}
      </main>
    </div>
  );
}
