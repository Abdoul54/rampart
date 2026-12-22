import { defineConfig } from "vitest/config";

// Pure logic only (lib/): what the pages do is covered by the browser flows in e2e/.
export default defineConfig({
  resolve: { alias: { "@": import.meta.dirname } },
  test: {
    environment: "node",
    include: ["lib/**/*.test.ts"],
  },
});
