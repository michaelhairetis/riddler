import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) =>
  fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // Point workspace imports at source, so tests run without a build step.
    alias: {
      "@riddler/protocol": src("protocol"),
      "@riddler/sync": src("sync"),
      "@riddler/transport": src("transport"),
      "@riddler/daemon": src("daemon"),
      "@riddler/crypto": src("crypto"),
      "@riddler/policy": src("policy"),
    },
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "server/src/**/*.test.ts", "test/**/*.test.ts"],
    // Shadow-repo tests shell out to git against real temp directories.
    testTimeout: 30_000,
  },
});
