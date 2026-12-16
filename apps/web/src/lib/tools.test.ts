import { applyLiveTool, toolsInRound } from "./tools.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runToolTests() {
  const secret = { path: "/tmp/secret" };
  const round = toolsInRound(
    [
      { type: "user" },
      {
        type: "assistant",
        content: [Object.assign({ type: "tool", id: "old", name: "bash", state: { status: "completed" } }, { arguments: secret, state: { status: "completed", input: secret } })],
      },
      { type: "user" },
      {
        type: "assistant",
        content: [
          { type: "reasoning" },
          Object.assign({ type: "tool", id: "call_1", name: "read", state: { status: "completed" } }, { arguments: secret, state: { status: "completed", input: secret } }),
        ],
      },
    ],
    [{ id: "old", name: "bash", status: "completed" }],
  );
  assert(JSON.stringify(round) === JSON.stringify([{ id: "call_1", name: "read", status: "completed" }]), "tool history is the current round's name and status");
  assert(!JSON.stringify(round).includes("secret"), "tool parameters are not copied out of the message");

  const live = toolsInRound(
    [
      { type: "user" },
      { type: "assistant", content: [{ type: "tool", id: "call_1", name: "read", state: { status: "streaming" } }] },
    ],
    [
      { id: "call_1", status: "completed" },
      { id: "call_2", name: "grep", status: "streaming" },
    ],
  );
  assert(live[0]?.name === "read" && live[0].status === "completed", "a live status keeps the name already on the tool part");
  assert(live[1]?.id === "call_2" && live[1].name === "grep", "a tool that is not in the message list yet still shows");

  const named = applyLiveTool([{ id: "call_1", name: "read", status: "streaming" }], { id: "call_1", status: "error" });
  assert(named.length === 1 && named[0]?.name === "read" && named[0].status === "error", "a tool frame without a name keeps the previous name");
  const extra = applyLiveTool([], Object.assign({ id: "call_9", name: "read", status: "completed" }, { input: secret }));
  assert(!("input" in extra[0]!), "a live tool keeps only id, name, and status");
  console.log("tools ok");
}
