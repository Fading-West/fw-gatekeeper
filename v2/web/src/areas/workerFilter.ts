import type { WorkerRow } from "../../../domain";
import { departmentLabel } from "../../../domain/workerFields";

// Identical predicate for the directory and the picker. Only IDs authorize writes.
export function matchesWorker(w: WorkerRow, search: string, show: "all" | "needs_face" | "inactive") {
  if (show === "inactive" ? w.active : !w.active) return false;
  if (show === "needs_face" && w.enrolled && !w.needsReenroll) return false;
  const q = search.trim().toLowerCase();
  return !q || [w.name, departmentLabel(w.department), w.employeeId ?? "", w.workerId]
    .some(value => value.toLowerCase().includes(q));
}
