import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBusTests } from "./bus.test.js";
import { env } from "./env.js";
import { runPendingTests } from "./pending.test.js";
import { runLiveTextTests } from "../../web/src/lib/live.test.js";

runBusTests();
runPendingTests();
runLiveTextTests();

const base = process.env.HARBOR_URL ?? `http://127.0.0.1:${env.harborPort}`;

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  return { status: response.status, body };
}

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

const health = await request("/api/health");
assert(health.status === 200, `health ${health.status}`);
const deadline = Date.now() + 20_000;
while (!health.body?.opencode?.healthy && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  const again = await request("/api/health");
  health.body = again.body;
}
assert(health.body?.opencode?.healthy, `opencode not healthy: ${health.body?.opencode?.lastError}`);

const root = mkdtempSync(join(tmpdir(), "harbor-check-"));
const workspace = await request("/api/workspaces", {
  method: "POST",
  body: JSON.stringify({ name: "check", rootPath: root }),
});
assert(workspace.status === 200, `workspace ${workspace.status} ${JSON.stringify(workspace.body)}`);

const chat = await request(`/api/workspaces/${workspace.body.id}/chats`, { method: "POST", body: "{}" });
assert(chat.status === 200 && chat.body.opencodeSessionId, `chat ${chat.status} ${JSON.stringify(chat.body)}`);

const clientId = crypto.randomUUID();
const first = await request(`/api/chats/${chat.body.id}/prompts`, {
  method: "POST",
  body: JSON.stringify({ clientId, text: "Reply with the single word pong." }),
});
assert(first.status === 200 && first.body.opencodeMessageId, `prompt ${first.status} ${JSON.stringify(first.body)}`);
const second = await request(`/api/chats/${chat.body.id}/prompts`, {
  method: "POST",
  body: JSON.stringify({ clientId, text: "Reply with the single word pong." }),
});
assert(second.status === 200, `replay ${second.status} ${JSON.stringify(second.body)}`);
assert(second.body.opencodeMessageId === first.body.opencodeMessageId, "replay created a second message id");

const messages = await request(`/api/chats/${chat.body.id}/messages`);
const users = (messages.body.data ?? []).filter(
  (message: { type?: string; metadata?: { harborClientId?: string } }) =>
    message.type === "user" && message.metadata?.harborClientId === clientId,
);
assert(users.length === 1, `expected 1 user message, got ${users.length}`);

const queuedId = crypto.randomUUID();
const queued = await request(`/api/chats/${chat.body.id}/prompts`, {
  method: "POST",
  body: JSON.stringify({ clientId: queuedId, text: "Hold this for later.", delivery: "queue" }),
});
assert(queued.status === 200, `queue ${queued.status} ${JSON.stringify(queued.body)}`);
if (queued.body.delivery === "queue") {
  const viewed = await request(`/api/chats/${chat.body.id}`);
  const listed = await request(`/api/chats/${chat.body.id}/messages`);
  const inMessages = (listed.body.data ?? []).some(
    (message: { metadata?: { harborClientId?: string } }) => message.metadata?.harborClientId === queuedId,
  );
  const match = (viewed.body.pending ?? []).find((item: { clientId?: string; text?: string | null }) => item.clientId === queuedId);
  assert(Boolean(match) !== inMessages, "queue accept should be pending until it appears in the transcript");
  if (match) assert(match.text === "Hold this for later.", `pending text ${JSON.stringify(match.text)}`);
} else {
  const viewed = await request(`/api/chats/${chat.body.id}`);
  assert(Array.isArray(viewed.body.pending), "chat detail includes pending");
}

const interrupted = await request(`/api/chats/${chat.body.id}/interrupt`, { method: "POST", body: "{}" });
assert(interrupted.status === 200, `interrupt ${interrupted.status}`);
const after = await request(`/api/chats/${chat.body.id}`);
assert(after.body.runState === "idle", `run_state after interrupt is ${after.body.runState}`);
assert(Array.isArray(after.body.pending), "pending is an array");

const wsBase = base.replace(/^http/, "ws");
const open = new WebSocket(`${wsBase}/api/ws`);
await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("websocket open timed out")), 2000);
  open.addEventListener("open", () => {
    clearTimeout(timer);
    resolve();
  });
  open.addEventListener("error", () => reject(new Error("websocket failed")));
});
const gapFrame = await new Promise<Record<string, unknown>>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("expected a gap frame")), 2000);
  open.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
    if (frame.type === "gap") {
      clearTimeout(timer);
      resolve(frame);
    }
  });
  open.send(JSON.stringify({ chats: [chat.body.id], afterSeq: 9_000_000_000 }));
});
assert(gapFrame.type === "gap", "a cursor from another process is a gap");
assert(typeof gapFrame.seq === "number", "gap carries the bus head");
open.close();

const invalid = new WebSocket(`${wsBase}/api/ws`);
const invalidCode = await new Promise<number>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("invalid hello did not close")), 2000);
  invalid.addEventListener("open", () => invalid.send("{"));
  invalid.addEventListener("close", (event) => {
    clearTimeout(timer);
    resolve(event.code);
  });
  invalid.addEventListener("error", () => reject(new Error("invalid websocket failed")));
});
assert(invalidCode === 1008, `invalid hello closed ${invalidCode}`);

console.log("harbor check passed");
console.log(JSON.stringify({ workspace: workspace.body.id, chat: chat.body.id, clientId, opencode: health.body.opencode.version }));
