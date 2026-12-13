import { defineConfig } from "tsdown";

// Production bundle: workspace packages are inlined, npm deps stay external
// (better-sqlite3 is native and must be resolved from node_modules).
export default defineConfig({
  entry: { index: "src/index.ts", "reset-password": "src/cli/reset-password.ts", backup: "src/cli/backup.ts", "rotate-identity": "src/cli/rotate-identity.ts" },
  format: "esm",
  platform: "node",
  target: "node26",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  dts: false,
  deps: {
    alwaysBundle: [/^@rampart\//],
  },
  copy: [{ from: "../../packages/db/drizzle", to: "dist" }],
});
