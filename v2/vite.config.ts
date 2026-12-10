// Owner: builder D (web). Dashboard SPA: root = web/, env (.env.local from `convex dev`) read from v2/.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  envDir: "..",
  publicDir: "public",
  plugins: [react(), tailwindcss()],
  // onnxruntime-web ships its own wasm loader; do not pre-bundle it (face module, builder B).
  optimizeDeps: { exclude: ["onnxruntime-web"] },
  assetsInclude: ["**/*.onnx"],
  build: { outDir: "../dist", emptyOutDir: true, target: "es2022" },
  server: { port: 5173, strictPort: true },
});
