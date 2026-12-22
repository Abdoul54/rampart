"use client";

import type { EnvironmentView, Me } from "@rampart/shared";
import { Toaster } from "@rampart/ui/components/toast";
import { TooltipProvider } from "@rampart/ui/components/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { BulkProvider } from "@/components/bulk/provider";
import { CommandPalette } from "@/components/command-palette";
import { ContainerActionsProvider } from "@/components/containers/actions";
import { MeProvider } from "@/lib/permissions";

export function Providers({ me, environments = null, children }: { me: Me; environments?: EnvironmentView[] | null; children: React.ReactNode }) {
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
          // Queries pause while the API is unreachable and resume after
          // (lib/connection.ts). A mutation is something the user just asked
          // for: it runs, and while reconnecting fails at once with a plain
          // "try again" instead of firing minutes later.
          mutations: { networkMode: "always" },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <MeProvider me={me} environments={environments}>
        <TooltipProvider delay={300}>
          <BulkProvider>
            <ContainerActionsProvider>
              {children}
              <CommandPalette />
            </ContainerActionsProvider>
          </BulkProvider>
          <Toaster />
        </TooltipProvider>
      </MeProvider>
    </QueryClientProvider>
  );
}
