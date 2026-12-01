import { Alert, AlertDescription, AlertTitle } from "@bulkhead/ui/components/alert";
import type { Metadata } from "next";
import { ContainerList } from "@/components/containers/list";
import { PageHeader } from "@/components/shell/page-header";
import { getContainers } from "@/lib/session";

export const metadata: Metadata = { title: "Containers" };

export default async function ContainersPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const containers = await getContainers(envId);
  if (!containers) {
    return (
      <>
        <PageHeader title="Containers" />
        <div className="p-4">
          <Alert variant="destructive">
            <AlertTitle>Can&apos;t list containers</AlertTitle>
            <AlertDescription>
              The Docker engine for this environment is unreachable, or you don&apos;t have access to
              its containers. Check the environment&apos;s status on the overview.
            </AlertDescription>
          </Alert>
        </div>
      </>
    );
  }
  return <ContainerList envId={envId} initial={containers} />;
}
