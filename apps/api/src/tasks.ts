export type TaskMark = "completed" | "cancelled" | null;

export function taskMark(row: { completedAt: Date | string | null; cancelledAt: Date | string | null }): TaskMark {
  if (row.completedAt) return "completed";
  if (row.cancelledAt) return "cancelled";
  return null;
}

export function isUniqueViolation(error: unknown) {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && (current as { code?: unknown }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
