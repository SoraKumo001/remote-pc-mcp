import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "src/jobs/**/*.test.ts"],
    testTimeout: 15000,
  },
});
