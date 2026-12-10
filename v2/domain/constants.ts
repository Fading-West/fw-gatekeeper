// Typed view of spec/constants.json. FROZEN (architect). Import constants from here, never inline literals.
import raw from "../spec/constants.json";

export const C = raw;
export type Constants = typeof raw;

export const MAX_SHIFT_MS = raw.shift.maxShiftHours * 3_600_000;
export const MODEL_VERSION: string = raw.face.modelVersion;
export const EMBEDDING_DIM: number = raw.face.recognizer.embeddingDim;
