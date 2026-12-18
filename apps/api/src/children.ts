import type { RunState } from "@harbor/db";

export type ListedChat = {
  id: string;
  parentChatId: string | null;
  archivedAt: Date | string | null;
  title: string | null;
};

export function listedChats<T extends ListedChat>(rows: T[], includeArchived: boolean, q?: string): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const hidden = new Map<string, boolean>();
  const isHidden = (id: string, trail: Set<string>): boolean => {
    const cached = hidden.get(id);
    if (cached !== undefined) return cached;
    if (trail.has(id)) {
      hidden.set(id, true);
      return true;
    }
    const row = byId.get(id);
    if (!row || (!includeArchived && row.archivedAt)) {
      hidden.set(id, true);
      return true;
    }
    if (!row.parentChatId) {
      hidden.set(id, false);
      return false;
    }
    trail.add(id);
    const parentHidden = isHidden(row.parentChatId, trail);
    hidden.set(id, parentHidden);
    return parentHidden;
  };
  const visible = rows.filter((row) => !isHidden(row.id, new Set()));
  const needle = q?.replace(/[%_]/g, "").trim().toLowerCase();
  if (!needle) return visible;
  const keep = new Set<string>();
  for (const row of visible) {
    if (!(row.title ?? "").toLowerCase().includes(needle)) continue;
    let current: T | undefined = row;
    const trail = new Set<string>();
    while (current && !trail.has(current.id)) {
      keep.add(current.id);
      trail.add(current.id);
      current = current.parentChatId ? byId.get(current.parentChatId) : undefined;
    }
  }
  return visible.filter((row) => keep.has(row.id));
}

type SessionSnap = {
  outcome?: "succeeded" | "failed" | "interrupted" | null;
  time?: { busy?: number | null; idle?: number | null; archived?: number | null };
};

export function adoptedRun(
  session: SessionSnap,
  waits: { permissions: number; questions: number } | null,
): { runState: RunState; waitKind: "permission" | "question" | null; outcome: "succeeded" | "failed" | "interrupted" | null; archivedAt: Date | null } {
  const archivedAt = typeof session.time?.archived === "number" ? new Date(session.time.archived) : null;
  const busy = typeof session.time?.busy === "number" ? session.time.busy : null;
  const idle = typeof session.time?.idle === "number" ? session.time.idle : null;
  const running = busy != null && (idle == null || busy > idle);
  if (waits && (waits.permissions > 0 || waits.questions > 0)) {
    return { runState: "needs_you", waitKind: waits.permissions > 0 ? "permission" : "question", outcome: null, archivedAt };
  }
  if (running) return { runState: "running", waitKind: null, outcome: null, archivedAt };
  if (session.outcome === "failed") return { runState: "failed", waitKind: null, outcome: "failed", archivedAt };
  const outcome = session.outcome === "succeeded" || session.outcome === "interrupted" ? session.outcome : null;
  return { runState: "idle", waitKind: null, outcome, archivedAt };
}
