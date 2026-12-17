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
    sourceActive?: boolean;
  })[];
};

// Pin the exact ordered projection as well as the two original file hashes.
// An offline reviewer can compute this without any network or Convex client.
export function directoryDigest(batch: ReviewedDirectory): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/initial-create/v1", batch }));
}
