// Owner: builder D (web). Dashboard SPA: root = web/, env (.env.local from `convex dev`) read from v2/.
// `vite --mode harness` swaps Convex, Convex Auth and the face engine for fixture mocks
// (web/src/harness/**) so every screen renders without a backend. Production builds never alias them.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import C from "./spec/constants.json" with { type: "json" };

const harness = (file: string) => fileURLToPath(new URL(`./web/src/harness/${file}`, import.meta.url));

// Only an approved, licensed deployment should opt in. Publish exactly the bytes
// checked here, never the whole cache (which may also contain partial downloads).
function faceModels(): Plugin {
  const assets = new Map<string, Buffer>();
  for (const { file, bytes, sha256 } of [C.face.detector, C.face.recognizer]) {
    if (!/^[a-zA-Z0-9_-]+\.onnx$/.test(file) || assets.has(`models/${file}`))
      throw new Error(`Invalid or duplicate model filename: ${file}`);
    const data = readFileSync(new URL(`./web/public/models/${file}`, import.meta.url));
    if (data.length !== bytes || createHash("sha256").update(data).digest("hex") !== sha256)
      throw new Error(`MODEL_DIGEST_MISMATCH: ${file}`);
    assets.set(`models/${file}`, data);
  }
  return {
    name: "verified-face-models",
    generateBundle() {
      for (const [fileName, source] of assets) this.emitFile({ type: "asset", fileName, source });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const data = assets.get(req.url?.split("?")[0].slice(1) ?? "");
        if (!data) return next();
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(data);
      });
    },
  };
}

const upstream = process.env.FWG_ENABLE_FACE_MODELS === "upstream";
const includeModels = process.env.FWG_ENABLE_FACE_MODELS === "1";

export default defineConfig(({ mode }) => ({
  root: "web",
  envDir: "..",
  publicDir: false,
  define: {
    "import.meta.env.VITE_REVIEW_WARNINGS": JSON.stringify(process.env.VITE_REVIEW_WARNINGS === "1" ? "1" : "0"),
    "import.meta.env.FWG_UPSTREAM_MODELS": JSON.stringify(upstream),
    "import.meta.env.FWG_FACE_MODELS": JSON.stringify(mode === "harness" || includeModels || upstream ? "ready" : "absent"),
  },
  plugins: [react(), tailwindcss(), includeModels && mode !== "harness" && faceModels()],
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
  server: {
    port: 5173,
    strictPort: true,
    // Keep Vite's default deny list and block direct reads through /public or /@fs.
    fs: { deny: [".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**", "**/public/models/**"] },
  },
}));
