import { isUniqueViolation, taskMark } from "./tasks.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runTaskMarkTests() {
  assert(taskMark({ completedAt: null, cancelledAt: null }) === null, "a new task has no human mark");
  assert(taskMark({ completedAt: new Date(), cancelledAt: null }) === "completed", "completed_at is the completed mark");
  assert(taskMark({ completedAt: null, cancelledAt: new Date() }) === "cancelled", "cancelled_at is the cancelled mark");
  assert(taskMark({ completedAt: new Date(), cancelledAt: new Date() }) === "completed", "a completed mark is read before a cancelled one");
  assert(isUniqueViolation({ code: "23505" }), "postgres unique violations are recognized");
  assert(isUniqueViolation({ cause: { code: "23505" } }), "a wrapped unique violation is recognized");
  assert(!isUniqueViolation({ code: "23503" }), "other constraint errors are not unique violations");
  assert(!isUniqueViolation(null), "a missing error is not a unique violation");
  console.log("task mark ok");
}
