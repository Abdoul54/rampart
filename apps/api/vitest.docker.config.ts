import { defineConfig } from "vitest/config";

/** scripts/test-docker.sh: the suites that need a real Docker Engine (and the docker CLI with compose). */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.docker.test.ts"],
    fileParallelism: false,
  },
});
