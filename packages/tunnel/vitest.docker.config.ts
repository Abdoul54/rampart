import { defineConfig } from "vitest/config";

/** scripts/test-docker.sh: the suite that needs a real Docker Engine. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.docker.test.ts"],
    fileParallelism: false,
  },
});
