// Owner: builder D (web). Dashboard SPA: root = web/, env (.env.local from `convex dev`) read from v2/.
// `vite --mode harness` swaps Convex, Convex Auth and the face engine for fixture mocks
// (web/src/harness/**) so every screen renders without a backend. Production builds never alias them.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { C } from "./domain/constants";

const harness = (file: string) => fileURLToPath(new URL(`./web/src/harness/${file}`, import.meta.url));
// public/ contains only the model cache. Never ship it just because it exists locally.
// Set FWG_ENABLE_FACE_MODELS=1 only for an approved, licensed build. The engine checks both digests.
const includeModels = process.env.FWG_ENABLE_FACE_MODELS === "1" &&
  [C.face.detector, C.face.recognizer].every(({ file, bytes }) =>
    statSync(new URL(`./web/public/models/${file}`, import.meta.url), { throwIfNoEntry: false })?.size === bytes
  );

export default defineConfig(({ mode }) => ({
  root: "web",
  envDir: "..",
  publicDir: includeModels && mode !== "harness" ? "public" : false,
  define: {
    "import.meta.env.FWG_FACE_MODELS": JSON.stringify(mode === "harness" || includeModels ? "ready" : "absent"),
  },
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
