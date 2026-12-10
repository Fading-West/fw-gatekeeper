// Node-only helpers for face/web tests: serve model files to fetch() and read raw RGB fixtures.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { C } from "../../domain/constants";
import type { RgbImage } from "./index";

export const V2_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const MODEL_DIR = process.env.FWG_MODEL_DIR ?? join(V2_ROOT, "web/public/models");
export const RGB_DIR = process.env.FWG_PARITY_RGB_DIR ?? join(V2_ROOT, "eval/samples/rgb");
export const MODEL_BASE = "http://models.test/";

export const modelsPresent = () =>
  [C.face.detector.file, C.face.recognizer.file].every((f) => existsSync(join(MODEL_DIR, f)));

/** Route fetch(<base><file>) to `<dir>/<file>` for each [base, dir] (Node's fetch has no file: support). */
export function serveModels(routes: [string, string][] = [[MODEL_BASE, MODEL_DIR]]) {
  vi.stubGlobal("fetch", async (url: string) => {
    for (const [base, dir] of routes) {
      const path = join(dir, String(url).slice(base.length));
      if (String(url).startsWith(base) && existsSync(path)) return new Response(readFileSync(path));
    }
    return new Response(null, { status: 404 });
  });
}

export function readRgb(name: string): RgbImage | null {
  const raw = join(RGB_DIR, `${name}.rgb`);
  if (!existsSync(raw)) return null;
  const { width, height } = JSON.parse(readFileSync(join(RGB_DIR, `${name}.json`), "utf8"));
  return { width, height, data: new Uint8Array(readFileSync(raw)) };
}
