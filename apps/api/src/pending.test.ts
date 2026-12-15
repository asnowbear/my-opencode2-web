import { pathToFileURL } from "node:url";
import { pendingQueues } from "./pending.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runPendingTests() {
  const accepts = [
    { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", opencodeMessageId: "msg_queue" },
    { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", opencodeMessageId: "msg_seen" },
    { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", opencodeMessageId: null },
  ];
  const pending = pendingQueues(
    accepts,
    { ids: new Set(["msg_seen"]), clientIds: new Set(["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]) },
    [{ id: "msg_queue", clientId: accepts[0]?.id ?? null, text: "later" }],
  );
  assert(pending.length === 1, "only the queue accept missing from the transcript stays pending");
  assert(pending[0]?.clientId === accepts[0]?.id, "pending keeps the client id");
  assert(pending[0]?.text === "later", "text is read from the inbox, not stored beside the accept");
  assert(pending[0]?.opencodeMessageId === "msg_queue", "pending keeps the opencode message id");

  const byClient = pendingQueues(
    [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", opencodeMessageId: "msg_inbox" }],
    { ids: new Set(), clientIds: new Set() },
    [{ id: "other", clientId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", text: "from client" }],
  );
  assert(byClient[0]?.text === "from client", "inbox text can match the client id");

  const noBody = pendingQueues(
    [{ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", opencodeMessageId: "msg_missing" }],
    { ids: new Set(), clientIds: new Set() },
    [],
  );
  assert(noBody[0]?.text === null, "a missing inbox item does not invent a body");
  console.log("pending queue ok");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) runPendingTests();
