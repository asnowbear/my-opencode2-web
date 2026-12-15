import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "./env.js";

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

const interrupted = await request(`/api/chats/${chat.body.id}/interrupt`, { method: "POST", body: "{}" });
assert(interrupted.status === 200, `interrupt ${interrupted.status}`);
const after = await request(`/api/chats/${chat.body.id}`);
assert(after.body.runState === "idle", `run_state after interrupt is ${after.body.runState}`);

console.log("HC-1 check passed");
console.log(JSON.stringify({ workspace: workspace.body.id, chat: chat.body.id, clientId, opencode: health.body.opencode.version }));
