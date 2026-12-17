import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/product.integration.ts"],
    server: { deps: { inline: ["convex-test"] } },
    testTimeout: 60000,
  },
});
