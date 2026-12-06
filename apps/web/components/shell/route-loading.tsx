import { SkeletonRows } from "@rampart/ui/components/skeleton";
import { PageHeader } from "./page-header";

/**
 * What a page shows while its data loads on navigation (loading.tsx): its
 * title at once, so the click registers, then rows in the shape of the list.
 * The skeleton itself only appears after 150ms (fast loads never flash it),
 * and screen readers hear what is loading.
 */
export function RouteLoading({
  title,
  label,
  parent,
  rows = 8,
  columns = 5,
}: {
  /** The page's title when it's known before the data ("Containers"); detail pages leave it out. */
  title?: string;
  /** What is loading, in words: "Loading containers". */
  label: string;
  parent?: { href: string; label: string };
  rows?: number;
  columns?: number;
}) {
  return (
    <>
      <PageHeader title={title ?? ""} {...(parent ? { parent } : {})} />
      {/* The toolbar strip most lists have, so the rows don't jump when it arrives. */}
      <div className="h-11 shrink-0 border-b border-border" />
      <SkeletonRows label={label} rows={rows} columns={columns} />
    </>
  );
}
