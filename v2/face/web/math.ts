// Pure embedding math shared by the browser face module and the Convex backend.
// Owner: builder B. Python twin: fwg_face/quality.py. Rule ids: R-ENROLL-* in spec/rules.md.
// No onnxruntime import here: convex/ imports this file.
import { C } from "../../domain/constants";

export type Embedding = ArrayLike<number>;

export function l2normalize(v: Embedding): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = norm > 0 ? v[i] / norm : v[i];
  return out;
}

/** Cosine similarity (float64 accumulation). Throws on dimension mismatch or non-finite values. */
export function cosine(a: Embedding, b: Embedding): number {
  if (a.length !== b.length) throw new Error("embedding dimension mismatch");
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("embedding has non-finite values");
    dot += x * y; na += x * x; nb += y * y;
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : 0;
}

export interface ConsistencyResult {
  ok: boolean;
  /** Indexes into the input that form the template. Empty when !ok. */
  kept: number[];
  /** Pairs (i, j, similarity rounded to 4 dp) below minPairwiseSimilarity, from the full input. */
  disagreeing: [number, number, number][];
}

/**
 * R-ENROLL-02 (port of v1 face-service/enrollment_quality.py select_consistent_embeddings):
 * keep all if every pair agrees; otherwise drop the single embedding with the lowest mean
 * similarity to the others (ties: drop the later one) and re-check once.
 * ok also requires kept.length >= minGoodFrames.
 */
export function consistencyGate(
  embeddings: Embedding[],
  minPairwise: number = C.enrollment.minPairwiseSimilarity,
  minGood: number = C.enrollment.minGoodFrames,
): ConsistencyResult {
  const n = embeddings.length;
  for (const e of embeddings) {
    if (e.length !== C.face.recognizer.embeddingDim) throw new Error("embedding must have 512 values");
  }
  if (n === 0) return { ok: false, kept: [], disagreeing: [] };
  const sims: number[][] = embeddings.map((a) => embeddings.map((b) => cosine(a, b)));
  const failing = (idx: number[]) => {
    const out: [number, number, number][] = [];
    for (let p = 0; p < idx.length; p++) {
      for (let q = p + 1; q < idx.length; q++) {
        const s = sims[idx[p]][idx[q]];
        if (s < minPairwise) out.push([idx[p], idx[q], Math.round(s * 1e4) / 1e4]);
      }
    }
    return out;
  };
  const all = [...Array(n).keys()];
  const disagreeing = failing(all);
  let kept = all;
  if (disagreeing.length > 0) {
    if (n < 2) kept = [];
    else {
      const means = all.map((i) => (sims[i].reduce((s, x) => s + x, 0) - sims[i][i]) / (n - 1));
      const min = Math.min(...means);
      let outlier = -1;
      for (let i = 0; i < n; i++) if (Math.abs(means[i] - min) <= 1e-8 + 1e-5 * Math.abs(min)) outlier = i;
      const remaining = all.filter((i) => i !== outlier);
      kept = failing(remaining).length > 0 ? [] : remaining;
    }
  }
  return { ok: kept.length >= minGood, kept: kept.length >= minGood ? kept : [], disagreeing };
}

/** R-ENROLL-03: template = L2-normalize(mean of L2-normalized kept embeddings). */
export function meanTemplate(embeddings: Embedding[]): Float32Array {
  if (embeddings.length === 0) throw new Error("no embeddings");
  const dim = embeddings[0].length;
  const acc = new Float64Array(dim);
  for (const e of embeddings) {
    const u = l2normalize(e);
    for (let i = 0; i < dim; i++) acc[i] += u[i];
  }
  for (let i = 0; i < dim; i++) acc[i] /= embeddings.length;
  return l2normalize(acc);
}

/** Wire format for the kiosk protocol: base64 of little-endian float32. */
export function embeddingToBase64(v: Embedding): string {
  const f = Float32Array.from(v as ArrayLike<number>);
  const bytes = new Uint8Array(f.buffer);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function embeddingFromBase64(b64: string): Float32Array {
  const s = atob(b64);
  if (s.length !== C.face.recognizer.embeddingDim * 4) throw new Error("embedding must be 2048 bytes");
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}
