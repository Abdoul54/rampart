import { Alert, AlertDescription, AlertTitle } from "@bulkhead/ui/components/alert";
import type { Metadata } from "next";
import { PageHeader } from "@/components/shell/page-header";
import { StackListView } from "@/components/stacks/list";
import { getStacks } from "@/lib/session";

export const metadata: Metadata = { title: "Stacks" };

export default async function StacksPage({ params }: { params: Promise<{ envId: string }> }) {
  const { envId } = await params;
  const data = await getStacks(envId);
  if (!data) {
    return (
      <>
        <PageHeader title="Stacks" />
        <div className="p-4">
          <Alert variant="destructive">
            <AlertTitle>Can&apos;t list stacks</AlertTitle>
            <AlertDescription>This environment doesn&apos;t exist, or you don&apos;t have access to it.</AlertDescription>
          </Alert>
        </div>
      </>
    );
  }
  return <StackListView envId={envId} initial={data} />;
}
