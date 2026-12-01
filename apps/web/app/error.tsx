"use client";

import { Button } from "@bulkhead/ui/components/button";
import { Logo } from "@/components/brand/logo";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="flex min-h-dvh flex-col items-center px-6 pt-[18vh]">
      <div className="flex w-full max-w-[340px] flex-col gap-6">
        <Logo />
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-medium">Something went wrong</h1>
          <p className="text-sm text-muted-foreground">
            The page couldn&apos;t load. If this keeps happening, check that the Bulkhead API is
            running and look at its logs.
          </p>
        </div>
        <Button variant="secondary" className="self-start" onClick={reset}>
          Try again
        </Button>
      </div>
    </main>
  );
}
