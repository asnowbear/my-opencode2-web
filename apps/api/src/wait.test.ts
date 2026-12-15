import { mapEvent, presentAsk } from "@harbor/opencode";
import { askedKind, chooseWait } from "./wait.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runWaitTests() {
  const asked = mapEvent({
    type: "permission.asked",
    data: { sessionID: "ses_1", id: "per_1", action: "edit", resources: ["README.md"], message: "touch readme" },
  });
  assert(asked?.kind === "wait" && asked.phase === "asked" && asked.waitKind === "permission" && asked.sessionID === "ses_1", "permission.asked waits for permission");
  assert(!("resources" in asked!) && !("message" in asked!), "a permission wait does not carry the request");

  const replied = mapEvent({ type: "permission.replied", data: { sessionID: "ses_1", requestID: "per_1", reply: "once" } });
  assert(replied?.kind === "wait" && replied.phase === "settled" && replied.waitKind === "permission", "permission.replied settles the permission");
  assert(!("reply" in replied!), "a permission reply is not kept on the harbor event");

  const question = mapEvent({
    type: "form.created",
    data: { form: { sessionID: "ses_2", title: "Questions", metadata: { kind: "question" }, fields: [{ key: "q0" }] } },
  });
  assert(question?.kind === "wait" && question.waitKind === "question" && question.sessionID === "ses_2", "a question form waits for an answer");
  assert(!("title" in question!) && !("fields" in question!), "a question wait does not carry the form");

  assert(mapEvent({ type: "form.created", data: { form: { sessionID: "ses_2", metadata: { kind: "auth" } } } }) === null, "other forms are not a question");
  const settled = mapEvent({ type: "form.replied", data: { sessionID: "ses_2", id: "frm_1", answer: { q0: "yes" } } });
  assert(settled?.kind === "wait" && settled.phase === "settled" && settled.waitKind === "question", "form.replied settles the question");
  assert(!("answer" in settled!), "an answer is not kept on the harbor event");
  assert(mapEvent({ type: "form.cancelled", data: { sessionID: "ses_2", id: "frm_1" } })?.kind === "wait", "form.cancelled settles the question");

  const started = mapEvent({ type: "session.execution.started", data: { sessionID: "ses_1" } });
  assert(started?.kind === "run" && started.runState === "running", "execution start is unchanged");

  const permissionFirst = presentAsk(
    [{ id: "per_1", action: "edit", resources: ["README.md"], message: "touch readme" }],
    [{ id: "frm_1", title: "Questions", metadata: { kind: "question" }, fields: [{ key: "q0", type: "string", description: "Ship it?" }] }],
  );
  assert(permissionFirst?.kind === "permission" && permissionFirst.action === "edit" && permissionFirst.message === "touch readme", "a pending permission is shown ahead of a question");
  assert(
    presentAsk([], [{ id: "frm_9", title: "Connect", metadata: { kind: "auth" }, fields: [] }]) === null,
    "a non-question form is not something to answer here",
  );
  const onlyQuestion = presentAsk([], [
    {
      id: "frm_1",
      title: "Questions",
      metadata: { kind: "question", tool: { messageID: "msg", id: "call" } },
      fields: [
        {
          key: "q0",
          type: "string",
          title: "Ship",
          description: "Ship it?",
          custom: true,
          options: [{ value: "yes", label: "yes", description: "do it" }],
        },
      ],
    },
  ]);
  assert(onlyQuestion?.kind === "question" && onlyQuestion.fields[0]?.description === "Ship it?" && onlyQuestion.fields[0].custom, "a question form is read live");

  assert(chooseWait({ permissions: 1, questions: 1 }).waitKind === "permission", "permission wins while both are pending");
  assert(chooseWait({ permissions: 0, questions: 2 }).waitKind === "question", "questions keep the chat waiting");
  assert(chooseWait({ permissions: 0, questions: 0 }).runState === "running" && chooseWait({ permissions: 0, questions: 0 }).waitKind === null, "no pending ask returns to running");
  assert(askedKind("permission", "question") === "permission", "a question does not hide a permission that is still open");
  assert(askedKind("question", "permission") === "permission", "a permission replaces a question");
  assert(askedKind(null, "question") === "question", "the first ask sets the kind");
  console.log("wait ok");
}
