// Two projects: "convex" (convex-test, builder A) and "unit" (pure TS: domain, face/web, web helpers, scripts).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "convex",
          include: ["convex/**/*.test.ts"],
          environment: "node",
          server: { deps: { inline: ["convex-test"] } },
        },
      },
      {
        test: {
          name: "unit",
          include: ["domain/**/*.test.ts", "face/web/**/*.test.ts", "web/src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
          environment: "node",
        },
      },
    ],
    passWithNoTests: true,
  },
});
