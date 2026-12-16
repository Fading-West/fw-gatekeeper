/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_CONVEX_URL: string;
  readonly FWG_UPSTREAM_MODELS: boolean;
  readonly FWG_FACE_MODELS: "ready" | "absent";
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
