import { Alert, AlertDescription, AlertTitle } from "@bulkhead/ui/components/alert";
import { PageHeader } from "@/components/shell/page-header";

/** Docker unreachable or no access: shown instead of a resource list. */
export function ResourcesUnavailable({ title, what }: { title: string; what: string }) {
  return (
    <>
      <PageHeader title={title} />
      <div className="p-4">
        <Alert variant="destructive">
          <AlertTitle>Can&apos;t list {what}</AlertTitle>
          <AlertDescription>
            The Docker engine for this environment is unreachable, or you don&apos;t have access to its {what}. Check the
            environment&apos;s status on the overview.
          </AlertDescription>
        </Alert>
      </div>
    </>
  );
}
