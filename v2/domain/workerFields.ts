// Keep the current Convex and SQLite representation. A display label must
// never become a department key or a value written back to the roster.
export type WorkerFields = { department?: string | null; employeeId?: string | null };

export function normalizeDepartment(value: WorkerFields["department"]): string {
  return value?.trim() ?? "";
}

export function departmentLabel(value: WorkerFields["department"]): string {
  return normalizeDepartment(value) || "Unknown department";
}
