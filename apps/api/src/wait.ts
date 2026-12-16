export type WaitKind = "permission" | "question";

export function chooseWait(pending: { permissions: number; questions: number }) {
  if (pending.permissions > 0) return { runState: "needs_you" as const, waitKind: "permission" as const };
  if (pending.questions > 0) return { runState: "needs_you" as const, waitKind: "question" as const };
  return { runState: "running" as const, waitKind: null };
}

export function askedKind(current: string | null, incoming: WaitKind): WaitKind {
  if (current === "permission") return "permission";
  return incoming;
}
