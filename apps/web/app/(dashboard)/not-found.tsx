"use client";

import { useQuery } from "@tanstack/react-query";
import { CompassIcon } from "lucide-react";
import { useParams, usePathname } from "next/navigation";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/shell/page-header";
import { environmentsQuery } from "@/lib/environments";
import { missingPage } from "@/lib/route-labels";

/** An address that leads nowhere, inside the app: the sidebar stays, and there is a way on. */
export default function NotFound() {
  const pathname = usePathname();
  const { envId } = useParams<{ envId?: string }>();
  const { data: environments } = useQuery(environmentsQuery());
  const inEnv = envId ?? /^\/env\/([^/]+)/.exec(pathname)?.[1];
  const page = missingPage(pathname, !inEnv || !environments || environments.some((e) => e.id === inEnv));
  return (
    <>
      <PageHeader title="Not found" />
      <EmptyState icon={<CompassIcon />} title={page.title} description={page.description} action={page.action} />
    </>
  );
}
