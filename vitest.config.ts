import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts", "src/host/**/*.test.ts", "src/client/**/*.test.ts", "src/standalone/**/*.test.ts"],
    passWithNoTests: false,
  },
});
