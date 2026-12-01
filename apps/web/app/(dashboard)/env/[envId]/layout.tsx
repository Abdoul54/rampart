import { notFound } from "next/navigation";
import { RememberEnvironment } from "@/components/environments/remember-environment";
import { getEnvironment } from "@/lib/session";

export default async function EnvironmentLayout({
  children,
  params,
}: Readonly<{ children: React.ReactNode; params: Promise<{ envId: string }> }>) {
  const { envId } = await params;
  // Unknown and forbidden look the same: no hint about what exists.
  if (!(await getEnvironment(envId))) notFound();
  return (
    <>
      <RememberEnvironment envId={envId} />
      {children}
    </>
  );
}
