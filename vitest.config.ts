import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/rule-proofs/**", "node_modules/**"],
    setupFiles: ["test/support/network-guard.ts"],
    testTimeout: 15000,
  },
});
