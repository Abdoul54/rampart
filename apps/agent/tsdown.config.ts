import { defineConfig } from "tsdown";

// One file, every dependency inlined: the image ships node and this bundle only.
export default defineConfig({
  entry: { agent: "src/main.ts" },
  format: "esm",
  platform: "node",
  target: "node26",
  outDir: "dist",
  clean: true,
  sourcemap: false,
  dts: false,
  deps: {
    alwaysBundle: [/.*/],
    // ws loads these native speed-ups only if they're installed: they aren't.
    neverBundle: ["bufferutil", "utf-8-validate"],
    onlyBundle: false,
  },
});
