import { lazy, Suspense } from "react";
import { Boundary } from "../../ui";

export const reviewEnabled = import.meta.env.VITE_REVIEW_WARNINGS === "1";
const Panel = import.meta.env.VITE_REVIEW_WARNINGS === "1"
  ? lazy(() => import("./Advisories").then(m => ({ default: m.ReviewAdvisories })))
  : null;

export function AdvisorySlot(props: { date?: string; from: string; to: string }) {
  if (!Panel) return null;
  return (
    <Boundary label="Review checks unavailable.">
      <Suspense fallback={<p role="status">Loading review checks…</p>}>
        <Panel {...props} />
      </Suspense>
    </Boundary>
  );
}
