import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node18",
  fixedExtension: true,
  dts: false,
  onlyBundle: ["@agent-tracker/shared"],
});
