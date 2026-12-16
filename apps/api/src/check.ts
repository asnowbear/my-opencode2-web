import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBusTests } from "./bus.test.js";
import { env } from "./env.js";
import { runPendingTests } from "./pending.test.js";
import { runLiveTextTests } from "../../web/src/lib/live.test.js";
import { runTaskMarkTests } from "./tasks.test.js";
import { runWaitTests } from "./wait.test.js";
import { runToolTests } from "../../web/src/lib/tools.test.js";

runBusTests();
runPendingTests();
runLiveTextTests();
runWaitTests();
runTaskMarkTests();
runToolTests();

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
await assertWaits(workspace.body.id, chat.body.id, chat.body.opencodeSessionId);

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
await assertTasks(workspace.body.id, chat.body.id);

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

async function assertTasks(workspaceId: string, chatId: string) {
  const missing = await request(`/api/workspaces/${workspaceId}/tasks`, { method: "POST", body: JSON.stringify({}) });
  assert(missing.status === 400, `task create without chat ${missing.status}`);
  const created = await request(`/api/workspaces/${workspaceId}/tasks`, {
    method: "POST",
    body: JSON.stringify({ chatId }),
  });
  assert(created.status === 200 && created.body.id && created.body.chatId === chatId, `task ${created.status} ${JSON.stringify(created.body)}`);
  assert(created.body.mark === null, "a new task has no human mark");
  assert(!("runState" in created.body) && !("status" in created.body), "a task does not own a run state");
  assert(created.body.chat?.runState === "idle", `task progress follows the chat, got ${created.body.chat?.runState}`);
  assert(!JSON.stringify(created.body).includes("secret") && !("input" in created.body) && !("arguments" in created.body), "a task does not carry tool parameters");
  const again = await request(`/api/workspaces/${workspaceId}/tasks`, {
    method: "POST",
    body: JSON.stringify({ chatId }),
  });
  assert(again.status === 200 && again.body.id === created.body.id, "tracking the same chat again does not create a second task");
  const parallel = await request(`/api/tasks/${created.body.id}/mark`, {
    method: "POST",
    body: JSON.stringify({ mark: "running" }),
  });
  assert(parallel.status === 400, `a task mark cannot be a run state ${parallel.status}`);
  const chatBefore = await request(`/api/chats/${chatId}`);
  const marked = await request(`/api/tasks/${created.body.id}/mark`, {
    method: "POST",
    body: JSON.stringify({ mark: "completed", runState: "failed" }),
  });
  assert(marked.status === 200 && marked.body.mark === "completed" && marked.body.completedAt && marked.body.cancelledAt === null, `complete ${marked.status} ${JSON.stringify(marked.body)}`);
  assert(!("runState" in marked.body), "completing a task still does not store a run state");
  const chatAfter = await request(`/api/chats/${chatId}`);
  assert(chatAfter.body.runState === chatBefore.body.runState, "marking a task does not change the chat run state");
  const listed = await request(`/api/workspaces/${workspaceId}/tasks`);
  const found = (listed.body ?? []).find((task: { id?: string; mark?: string; chat?: { runState?: string } }) => task.id === created.body.id);
  assert(listed.status === 200 && found?.mark === "completed" && found.chat?.runState === chatAfter.body.runState, "the task stays listed with the chat's run state");
  const cancelled = await request(`/api/tasks/${created.body.id}/mark`, {
    method: "POST",
    body: JSON.stringify({ mark: "cancelled" }),
  });
  assert(cancelled.status === 200 && cancelled.body.mark === "cancelled" && cancelled.body.completedAt === null && cancelled.body.cancelledAt, `cancel ${JSON.stringify(cancelled.body)}`);
  const reopened = await request(`/api/tasks/${created.body.id}/mark`, {
    method: "POST",
    body: JSON.stringify({ mark: "open" }),
  });
  assert(reopened.status === 200 && reopened.body.mark === null && reopened.body.completedAt === null && reopened.body.cancelledAt === null, `reopen ${JSON.stringify(reopened.body)}`);
  const unknown = await request(`/api/tasks/${crypto.randomUUID()}/mark`, {
    method: "POST",
    body: JSON.stringify({ mark: "completed" }),
  });
  assert(unknown.status === 404, `missing task ${unknown.status}`);
  const foreign = await request(`/api/workspaces/${workspaceId}/tasks`, {
    method: "POST",
    body: JSON.stringify({ chatId: crypto.randomUUID() }),
  });
  assert(foreign.status === 404, `missing chat ${foreign.status}`);
  await assertViewerCannotWrite(workspaceId, chatId, created.body.id);
}

async function assertViewerCannotWrite(workspaceId: string, chatId: string, taskId: string) {
  const { db, sql } = await import("./db.js");
  const { and, eq } = await import("drizzle-orm");
  const { DEV_USER_ID, members } = await import("@harbor/db");
  const where = and(eq(members.workspaceId, workspaceId), eq(members.userId, DEV_USER_ID));
  try {
    await db.update(members).set({ role: "viewer" }).where(where);
    const deniedMark = await request(`/api/tasks/${taskId}/mark`, {
      method: "POST",
      body: JSON.stringify({ mark: "completed" }),
    });
    assert(deniedMark.status === 403, `viewer mark ${deniedMark.status}`);
    const deniedCreate = await request(`/api/workspaces/${workspaceId}/tasks`, {
      method: "POST",
      body: JSON.stringify({ chatId }),
    });
    assert(deniedCreate.status === 403, `viewer track ${deniedCreate.status}`);
    const listed = await request(`/api/workspaces/${workspaceId}/tasks`);
    assert(listed.status === 200 && Array.isArray(listed.body), `viewer can list tasks ${listed.status}`);
  } finally {
    await db.update(members).set({ role: "owner" }).where(where);
    await sql.end({ timeout: 5 });
  }
}

async function opencodeRequest(path: string, init?: RequestInit) {
  const authorization = `Basic ${Buffer.from(`opencode:${env.opencodePassword}`).toString("base64")}`;
  const response = await fetch(`http://127.0.0.1:${env.opencodePort}${path}`, {
    ...init,
    headers: { authorization, "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function untilChat(id: string, ready: (view: { status: number; body: Record<string, unknown> }) => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last: { status: number; body: Record<string, unknown> } | null = null;
  while (Date.now() < deadline) {
    last = await request(`/api/chats/${id}`);
    if (last && ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for chat: ${JSON.stringify(last?.body)}`);
}

async function assertWaits(workspaceId: string, chatId: string, sessionID: string) {
  const createdPromise = opencodeRequest(`/api/session/${encodeURIComponent(sessionID)}/form`, {
    method: "POST",
    body: JSON.stringify({
      title: "Questions",
      metadata: { kind: "question" },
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
    }),
  });
  const waiting = await untilChat(
    chatId,
    (view) => view.body.runState === "needs_you" && view.body.waitKind === "question" && (view.body.ask as { kind?: string } | null)?.kind === "question",
  );
  const ask = waiting.body.ask as { id: string; fields?: { description?: string }[] };
  assert(ask.fields?.some((field) => field.description === "Ship it?"), "the open chat reads the question from opencode");
  const listed = await request(`/api/workspaces/${workspaceId}/chats`);
  assert(listed.body.some((item: { id?: string; waitKind?: string }) => item.id === chatId && item.waitKind === "question"), "the chat list records the question kind");
  assert(!JSON.stringify(listed.body).includes("Ship it?"), "the chat list does not store the question");
  const decided = await request(`/api/chats/${chatId}/decisions`, {
    method: "POST",
    body: JSON.stringify({ kind: "question", id: ask.id, answer: { q0: "yes" } }),
  });
  assert(decided.status === 204, `decision ${decided.status} ${JSON.stringify(decided.body)}`);
  const created = await createdPromise;
  const formId = created.body?.data?.id ?? created.body?.id;
  assert(created.status === 200 && formId === ask.id, `question form ${created.status} ${JSON.stringify(created.body)}`);
  const running = await untilChat(chatId, (view) => view.body.runState === "running" && view.body.waitKind == null && view.body.ask == null);
  assert(running.body.runState === "running", "answering returns the round to running");
  let stopPermissionPoll = false;
  const permission = opencodeRequest(`/api/session/${encodeURIComponent(sessionID)}/permission`, {
    method: "POST",
    body: JSON.stringify({ action: "edit", resources: ["README.md"] }),
  });
  const permissionPoll = (async () => {
    const deadline = Date.now() + 8_000;
    while (!stopPermissionPoll && Date.now() < deadline) {
      const view = await request(`/api/chats/${chatId}`);
      const ask = view.body.ask as { kind?: string } | null;
      if (view.body.runState === "needs_you" && view.body.waitKind === "permission" && ask?.kind === "permission") return view;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  })();
  const permissionWait = await Promise.race([
    permission.then((body) => ({ type: "created" as const, body })),
    permissionPoll.then((view) => ({ type: "waiting" as const, view })),
  ]);
  stopPermissionPoll = true;
  if (permissionWait.type === "waiting" && permissionWait.view) {
    const requestId = (permissionWait.view.body.ask as { id: string; action?: string; resources?: string[] }).id;
    const permissionAsk = permissionWait.view.body.ask as { action?: string; resources?: string[] };
    assert(permissionAsk.action === "edit" && permissionAsk.resources?.includes("README.md"), "the open chat reads the permission from opencode");
    const listWhileWaiting = await request(`/api/workspaces/${workspaceId}/chats`);
    assert(!JSON.stringify(listWhileWaiting.body).includes("README.md"), "the chat list does not store the permission");
    const allow = await request(`/api/chats/${chatId}/decisions`, {
      method: "POST",
      body: JSON.stringify({ kind: "permission", id: requestId, decision: "once" }),
    });
    assert(allow.status === 204, `permission decision ${allow.status} ${JSON.stringify(allow.body)}`);
    await untilChat(chatId, (view) => view.body.runState === "running" && view.body.waitKind == null);
    await permission;
  } else if (permissionWait.type === "created") {
    const effect = permissionWait.body.body?.data?.effect ?? permissionWait.body.body?.effect;
    assert(effect === "allow" || effect === "deny", `permission create ${permissionWait.body.status} ${JSON.stringify(permissionWait.body.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterPermission = await request(`/api/chats/${chatId}`);
    assert(afterPermission.body.runState === "running" && afterPermission.body.waitKind == null, "an automatic permission does not pretend to wait");
  } else {
    throw new Error("permission was neither asked nor resolved");
  }
  const stopped = await request(`/api/chats/${chatId}/interrupt`, { method: "POST", body: "{}" });
  assert(stopped.status === 200, `interrupt after wait ${stopped.status}`);
  const idle = await untilChat(chatId, (view) => view.body.runState === "idle" && view.body.waitKind == null);
  assert(idle.body.outcome === "interrupted", "stopping a waited round is still interrupted");
}
