import { mapEvent } from "@harbor/opencode";
import { adoptedRun, listedChats } from "./children.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runChildTests() {
  assert(mapEvent({ type: "session.created", data: { sessionID: "ses_root", title: "根" } }) === null, "a session without a parent is not a sub-chat");
  assert(
    mapEvent({
      type: "session.forked",
      data: { sessionID: "ses_fork", parentID: "ses_root", boundary: { type: "through", messageID: "msg_1" } },
    }) === null,
    "a fork is not a sub-chat",
  );
  const child = mapEvent({
    type: "session.created",
    data: {
      sessionID: "ses_child",
      parentID: "ses_root",
      title: "查目录",
      agent: "explore",
      model: { id: "m", providerID: "p" },
      metadata: { harborClientId: "nope" },
    },
  });
  assert(
    child?.kind === "child" &&
      child.sessionID === "ses_child" &&
      child.parentID === "ses_root" &&
      child.title === "查目录" &&
      child.agent === "explore" &&
      child.providerID === "p" &&
      child.modelID === "m",
    "a child session keeps the parent link and the title",
  );
  assert(child?.kind === "child" && !("metadata" in child), "child metadata stays in OpenCode");
  assert(mapEvent({ type: "session.created", data: { sessionID: "", parentID: "ses_root" } }) === null, "a child event needs a session id");
  const archived = mapEvent({ type: "session.archived", data: { sessionID: "ses_root" } });
  assert(archived?.kind === "archived" && archived.sessionID === "ses_root", "archive names the session and nothing else");
  assert(mapEvent({ type: "session.unarchived", data: { sessionID: "ses_root" } })?.kind === "unarchived", "unarchive clears that session");
  assert(mapEvent({ type: "session.deleted", data: { sessionID: "ses_root" } })?.kind === "deleted", "delete names the session");

  const rows = [
    { id: "p", parentChatId: null, archivedAt: null, title: "父" },
    { id: "c", parentChatId: "p", archivedAt: null, title: "子" },
    { id: "g", parentChatId: "c", archivedAt: null, title: "孙" },
    { id: "a", parentChatId: null, archivedAt: new Date(1), title: "归档" },
    { id: "ac", parentChatId: "a", archivedAt: null, title: "归档的孩子" },
  ];
  assert(listedChats(rows, false).map((row) => row.id).join() === "p,c,g", "the default list keeps a live family and hides an archived one");
  assert(listedChats(rows, true).map((row) => row.id).join() === "p,c,g,a,ac", "archived=true keeps archived parents and their children");
  assert(
    listedChats(rows, false, "孙").map((row) => row.id).join() === "p,c,g",
    "a title match keeps the ancestors so the child can stay nested",
  );
  assert(
    listedChats(
      rows.filter((row) => row.id !== "a"),
      false,
    ).every((row) => row.id !== "ac"),
    "a child whose parent is archived is not promoted to a root",
  );

  const running = adoptedRun({ time: { busy: 10, idle: 5 }, outcome: "succeeded" }, null);
  assert(running.runState === "running" && running.outcome === null && running.waitKind === null, "a busy child is running");
  const failed = adoptedRun({ time: { busy: 5, idle: 10 }, outcome: "failed" }, null);
  assert(failed.runState === "failed" && failed.outcome === "failed", "a finished failure stays failed");
  const waiting = adoptedRun({ time: { busy: 10 }, outcome: "succeeded" }, { permissions: 1, questions: 1 });
  assert(waiting.runState === "needs_you" && waiting.waitKind === "permission" && waiting.outcome === null, "a pending permission is needs_you");
  const question = adoptedRun({ time: { busy: 10 } }, { permissions: 0, questions: 2 });
  assert(question.waitKind === "question", "a question without a permission is wait_kind question");
  const idle = adoptedRun({ time: { idle: 4, archived: 20 }, outcome: "interrupted" }, null);
  assert(idle.runState === "idle" && idle.outcome === "interrupted" && idle.archivedAt?.getTime() === 20, "archive is a timestamp, not a run state");
}
