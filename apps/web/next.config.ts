import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

const apiInternalUrl = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:3000";

export default function nextConfig(phase: string): NextConfig {
  return {
    // Ships inside the single Bulkhead image; Hono proxies to it (CLAUDE.md rule 8).
    output: "standalone",
    transpilePackages: ["@bulkhead/ui", "@bulkhead/shared", "@bulkhead/policy"],
    poweredByHeader: false,
    // No next/image in the UI: the optimizer is off, so sharp is never loaded.
    // The Dockerfile drops it (and libvips, ~18 MB of native code with its own
    // CVE stream) from the standalone output, where Next's server trace adds it.
    images: { unoptimized: true },
    // Dev only: Next's dev server can't proxy WebSockets, so the browser opens
    // them on the API's port directly. In production they're same-origin.
    env: phase === PHASE_DEVELOPMENT_SERVER ? { NEXT_PUBLIC_WS_PORT: process.env.PORT_API ?? "3000" } : {},
    async rewrites() {
      // Dev only: you browse Next on :3001 (hot reload) and /api goes to Hono.
      // In production Hono owns the public port and proxies the other way.
      if (phase !== PHASE_DEVELOPMENT_SERVER) return [];
      return [{ source: "/api/:path*", destination: `${apiInternalUrl}/api/:path*` }];
    },
  };
}
