// Owner: builder D (web). Dashboard SPA: root = web/, env (.env.local from `convex dev`) read from v2/.
// `vite --mode harness` swaps Convex, Convex Auth and the face engine for fixture mocks
// (web/src/harness/**) so every screen renders without a backend. Production builds never alias them.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const harness = (file: string) => fileURLToPath(new URL(`./web/src/harness/${file}`, import.meta.url));

export default defineConfig(({ mode }) => ({
  root: "web",
  envDir: "..",
  publicDir: "public",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias:
      mode === "harness"
        ? [
            { find: /^convex\/react$/, replacement: harness("convexMock.ts") },
            { find: /^@convex-dev\/auth\/react$/, replacement: harness("authMock.tsx") },
            { find: /^(\.\.\/)+face\/web$/, replacement: harness("faceMock.ts") },
          ]
        : [],
  },
  // onnxruntime-web ships its own wasm loader; do not pre-bundle it (face module, builder B).
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  assetsInclude: ["**/*.onnx"],
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      output: {
        // Keep React + Convex client in one cached vendor chunk; areas stay in their own chunks.
        manualChunks: (id) => (/node_modules\/(react|react-dom|scheduler|convex|@convex-dev)\//.test(id) ? "vendor" : undefined),
      },
    },
  },
  server: { port: 5173, strictPort: true },
}));
