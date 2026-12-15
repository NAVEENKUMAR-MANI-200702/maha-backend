import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/local/**/*.local.ts"],
    setupFiles: ["tests/local/setupEnv.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
