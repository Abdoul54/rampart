import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@bulkhead/ui/components/empty";
import { ServerIcon } from "lucide-react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { FleetView } from "@/components/dashboard/fleet-view";
import { PageHeader } from "@/components/shell/page-header";
import { ENV_COOKIE } from "@/lib/environments";
import { getEnvironments, getMe } from "@/lib/session";

/**
 * Entry point. Two or more readable environments: the fleet view. One: open
 * it (the environment used last if the user can still read it).
 */
export default async function Home() {
  const [me, environments] = await Promise.all([getMe(), getEnvironments()]);
  // Blocked on 2FA: the layout shows only enrolment; don't redirect anywhere.
  if (me?.twoFactor.blocked) return null;
  if (environments.length >= 2) return <FleetView />;
  const remembered = (await cookies()).get(ENV_COOKIE)?.value;
  const target = environments.find((e) => e.id === remembered) ?? environments[0];
  if (target) redirect(`/env/${target.id}`);
  if (me?.permissions.includes("environments:manage")) redirect("/settings/environments");

  return (
    <>
      <PageHeader title="Overview" />
      <div className="flex flex-1 items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>No environments available</EmptyTitle>
            <EmptyDescription>
              You don&apos;t have access to any Docker environment yet. Ask an admin to grant you
              access.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    </>
  );
}
