import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Through a real agent tunnel to a real Docker Engine: scripts/test-docker.sh only.
    exclude: ["src/**/*.docker.test.ts"],
    // Half the cores: the suites are CPU-bound (real scrypt sign-ins), so more
    // workers don't finish sooner alone, and under `turbo run check-types lint
    // test build` a worker per core competes with tsc, eslint and Next's build
    // and pushed tests past the 5 s timeout.
    maxWorkers: "50%",
  },
});
