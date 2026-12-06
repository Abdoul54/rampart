import { Button, buttonVariants } from "@rampart/ui/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@rampart/ui/components/empty";
import { cn } from "@rampart/ui/lib/utils";
import Link from "next/link";

/** The one thing that fills an empty list: a link or a button. */
export type EmptyAction = { label: string; href: string; onClick?: never } | { label: string; onClick: () => void; href?: never };

/**
 * An empty list says what it is and offers the one action that fills it.
 * When filters hide everything, the action clears them instead (`filtered`),
 * so "nothing here" and "nothing matches" never read the same.
 */
export function EmptyState({
  title,
  description,
  action,
  secondary,
  icon,
  className,
  children,
}: {
  title: string;
  /** What the list holds and where its rows come from, in a sentence or two. */
  description: React.ReactNode;
  action?: EmptyAction | undefined;
  /** A quieter second way in (e.g. "Learn how scans work"); rarely needed. */
  secondary?: EmptyAction | undefined;
  /** A lucide icon, shown muted above the title. */
  icon?: React.ReactNode;
  className?: string;
  /** A custom action (e.g. a button with its own pending state) instead of `action`. */
  children?: React.ReactNode;
}) {
  return (
    <Empty className={cn("py-14", className)}>
      <EmptyHeader className="max-w-md">
        {icon && (
          <EmptyMedia variant="icon" className="bg-group-header text-muted-foreground">
            {icon}
          </EmptyMedia>
        )}
        <EmptyTitle className="text-foreground">{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {(action || secondary || children) && (
        <EmptyContent className="flex-row justify-center">
          {children}
          {action && <ActionButton action={action} variant="default" />}
          {secondary && <ActionButton action={secondary} variant="ghost" />}
        </EmptyContent>
      )}
    </Empty>
  );
}

function ActionButton({ action, variant }: { action: EmptyAction; variant: "default" | "ghost" }) {
  // Navigation stays a link (role and all), styled as a button.
  if (action.href !== undefined) {
    return (
      <Link href={action.href} className={buttonVariants({ size: "sm", variant })}>
        {action.label}
      </Link>
    );
  }
  return (
    <Button size="sm" variant={variant} onClick={action.onClick}>
      {action.label}
    </Button>
  );
}
