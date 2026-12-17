import type { WorkerFields } from "./workerFields";
import { canonicalJson, sha256HexSync } from "./digest";

export const SHIFTBOARD_SIZE = 84;

export type ReviewedDirectory = {
  inputHash: string;
  reviewHash: string;
  asOf: string;
  reviewer: string;
  rows: (WorkerFields & {
    sourceId: string;
    name: string;
    active: boolean;
    sourceActive: boolean | null; // explicit null only for a source with no supplied status
  })[];
};

export type ImportTarget = { deployment: string; timezone: string };

// Pin the exact ordered projection as well as the two original file hashes.
// An offline reviewer can compute this without any network or Convex client.
export function directoryDigest(batch: ReviewedDirectory, target: ImportTarget): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/initial-create/v2", target, batch }));
}

// Separate operator attestation. Never derive or install this from the dashboard.
export function deviceFreeDigest(digest: string, factoryDate: string): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/no-devices/v1", digest, factoryDate }));
}
