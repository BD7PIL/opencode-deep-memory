import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Isolate the documented compression env surface (DEEP_MEMORY_RETENTION_*,
    // DEEP_MEMORY_COMPRESSION_AGENT, DEEP_MEMORY_CONSOLIDATION_AGENT) from the
    // host machine so a configured developer/CI box does not fail the suite.
    setupFiles: ["./tests/setup-env.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*-types.ts"],
      // Hard floor — only ratchets up. Raise a number together with the tests
      // that raised it; never lower one to make a red build green. Measured at
      // 2026-10-21 on node 24: statements 85.4 / branches 81.4 / functions 90.4.
      // 24 is the unified main line (dev machine, CI gate leg and the engine
      // runtime all run 24); the CI node-20 leg is an engines-floor
      // compatibility check and does not run coverage. The gaps below are
      // margin for refactors that add yet-uncovered paths.
      thresholds: {
        statements: 85,
        branches: 80,
        functions: 88,
        lines: 85,
      },
    },
  },
});
