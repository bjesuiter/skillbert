import { defineConfig } from "tsdown";

export default defineConfig({
  entry: "src/index.ts",
  format: "esm",
  platform: "neutral",
  minify: true,
  deps: {
    alwaysBundle: () => true,
    // Workerd provides these modules. Bundle npm packages with the Worker.
    neverBundle: [/^(cloudflare|node|workerd):/],
    onlyBundle: false,
  },
  inputOptions: {
    resolve: { conditionNames: ["workerd", "worker", "browser"] },
  },
  outputOptions: { codeSplitting: false },
  sourcemap: true,
});
