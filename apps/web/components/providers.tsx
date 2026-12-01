"use client";

import type { Me } from "@bulkhead/shared";
import { Toaster } from "@bulkhead/ui/components/toast";
import { TooltipProvider } from "@bulkhead/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { CommandPalette } from "@/components/command-palette";
import { ContainerActionsProvider } from "@/components/containers/actions";
import { MeProvider } from "@/lib/permissions";

export function Providers({ me, children }: { me: Me; children: React.ReactNode }) {
  // One client per browser session (never shared between requests on the server).
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 10_000,
            retry: 1,
            refetchIntervalInBackground: false,
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <MeProvider me={me}>
        <TooltipProvider delay={300}>
          <ContainerActionsProvider>
            {children}
            <CommandPalette />
          </ContainerActionsProvider>
          <Toaster />
        </TooltipProvider>
      </MeProvider>
    </QueryClientProvider>
  );
}
