import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // The real-Docker suite runs from scripts/test-docker.sh only.
    exclude: ["src/**/*.docker.test.ts"],
  },
});
