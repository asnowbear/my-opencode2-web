import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBusTests } from "./bus.test.js";
import { createClient } from "@harbor/opencode";
import { runChildTests } from "./children.test.js";
import { env, opencodeBaseUrl } from "./env.js";
import { runPendingTests } from "./pending.test.js";
import { runLiveTextTests } from "../../web/src/lib/live.test.js";
import { runSettingsTests } from "./settings.test.js";
import { runTaskMarkTests } from "./tasks.test.js";
import { runWaitTests } from "./wait.test.js";
import { runToolTests } from "../../web/src/lib/tools.test.js";

runBusTests();
runChildTests();
runPendingTests();
runLiveTextTests();
runWaitTests();
runSettingsTests();
runTaskMarkTests();
runToolTests();

const base = process.env.HARBOR_URL ?? `http://127.0.0.1:${env.harborPort}`;

let cookie = "";

function readSetCookie(response: Response) {
  const lines = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = line.split(";")[0]?.trim() ?? "";
    if (pair.startsWith("harbor_user=")) return pair;
  }
  return "";
}

async function request(path: string, init?: RequestInit, jar?: string) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      cookie: jar ?? cookie,
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  const nextCookie = readSetCookie(response);
  return { status: response.status, body, cookie: nextCookie || (jar ?? cookie) };
}

function openSocket(jar?: string) {
  const wsBase = base.replace(/^http/, "ws");
  const url = `${wsBase}/api/ws`;
  if (!jar) return new WebSocket(url);
  const Socket = WebSocket as unknown as new (address: string, options: { headers: { cookie: string } }) => WebSocket;
  return new Socket(url, { headers: { cookie: jar } });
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

const anon = await request("/api/workspaces");
assert(anon.status === 401, `anonymous workspaces ${anon.status}`);
const loggedOut = await request("/api/login", {
  method: "POST",
  body: JSON.stringify({ email: "dev@harbor.local" }),
});
assert(loggedOut.status === 200 && loggedOut.body?.email === "dev@harbor.local" && loggedOut.cookie.startsWith("harbor_user="), `login ${loggedOut.status}`);
cookie = loggedOut.cookie;
const signedOut = await request("/api/logout", { method: "POST", body: "{}" });
assert(signedOut.status === 204, `logout ${signedOut.status}`);
cookie = "";
const afterLogout = await request("/api/me");
assert(afterLogout.status === 401, `me after logout ${afterLogout.status}`);
const loggedIn = await request("/api/login", {
  method: "POST",
  body: JSON.stringify({ email: "dev@harbor.local" }),
});
assert(loggedIn.status === 200 && loggedIn.body?.id, `login again ${loggedIn.status}`);
cookie = loggedIn.cookie;
const me = loggedIn.body as { id: string; email: string; name: string };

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
  (message: { type?: string; metadata?: { harborClientId?: string; actorId?: string } }) =>
    message.type === "user" && message.metadata?.harborClientId === clientId,
);
assert(users.length === 1, `expected 1 user message, got ${users.length}`);
assert(users[0]?.metadata?.actorId === me.id, "the transcript records who sent the message");
assert(messages.body.actors?.[me.id]?.name === me.name, `transcript name ${messages.body.actors?.[me.id]?.name}`);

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
await assertSettings(workspace.body.id, me.id);
await assertPeople(workspace.body.id, chat.body.id, me, clientId);
await assertTasks(workspace.body.id, chat.body.id, me.id);
await assertSubchats(workspace.body.id, root, chat.body.opencodeSessionId);

const anonWs = openSocket();
const anonCode = await new Promise<number>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("anonymous websocket stayed open")), 2000);
  anonWs.addEventListener("close", (event) => {
    clearTimeout(timer);
    resolve(event.code);
  });
  anonWs.addEventListener("error", () => {});
});
assert(anonCode === 1008, `anonymous websocket closed ${anonCode}`);

const outsiderLogin = await request("/api/login", {
  method: "POST",
  body: JSON.stringify({ email: `outsider-${crypto.randomUUID()}@harbor.local`, name: "Outsider" }),
});
assert(outsiderLogin.status === 200 && outsiderLogin.cookie.startsWith("harbor_user="), `outsider login ${outsiderLogin.status}`);
const outsiderHidden = await request(`/api/workspaces/${workspace.body.id}/chats`, undefined, outsiderLogin.cookie);
assert(outsiderHidden.status === 404, `outsider chats ${outsiderHidden.status}`);
const outsider = openSocket(outsiderLogin.cookie);
const outsiderCode = await new Promise<number>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("outsider socket stayed open")), 2000);
  outsider.addEventListener("open", () => outsider.send(JSON.stringify({ chats: [chat.body.id] })));
  outsider.addEventListener("close", (event) => {
    clearTimeout(timer);
    resolve(event.code);
  });
  outsider.addEventListener("error", () => reject(new Error("outsider websocket failed")));
});
assert(outsiderCode === 1008, `outsider hello closed ${outsiderCode}`);

const open = openSocket(cookie);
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

const invalid = openSocket(cookie);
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

type ChatListRow = {
  id: string;
  opencodeSessionId: string;
  parentChatId: string | null;
  title: string | null;
  archivedAt: string | null;
  runState: string;
};

async function listChats(workspaceId: string, archived = false) {
  const listed = await request(`/api/workspaces/${workspaceId}/chats${archived ? "?archived=true" : ""}`);
  assert(listed.status === 200 && Array.isArray(listed.body), `list chats ${listed.status}`);
  return listed.body as ChatListRow[];
}

async function waitForChats(workspaceId: string, ready: (rows: ChatListRow[]) => boolean, archived = false) {
  const deadline = Date.now() + 10_000;
  let last: ChatListRow[] = [];
  while (Date.now() < deadline) {
    last = await listChats(workspaceId, archived);
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`sub-chats did not settle: ${JSON.stringify(last)}`);
}

async function assertSubchats(workspaceId: string, directory: string, liveSessionId: string) {
  const oc = createClient(opencodeBaseUrl, env.opencodePassword);
  const stray = await oc.session.create({ location: { directory }, title: "不要建行" });
  let forkId: string | null = null;
  let parentSessionId: string | null = null;
  try {
    const fork = await oc.session.fork({ sessionID: liveSessionId });
    forkId = fork.id;
    assert(!fork.parentID, "a fork is a new root session, not a child");
    const parent = await request(`/api/workspaces/${workspaceId}/chats`, { method: "POST", body: "{}" });
    assert(parent.status === 200 && parent.body.opencodeSessionId && parent.body.parentChatId == null, `parent chat ${parent.status} ${JSON.stringify(parent.body)}`);
    parentSessionId = parent.body.opencodeSessionId as string;
    const childSession = await oc.session.create({ parentID: parentSessionId, title: "查目录" });
    assert(childSession.parentID === parentSessionId, "OpenCode records the parent on the child session");
    const grandchild = await oc.session.create({ parentID: childSession.id, title: "再下一层" });
    const family = await waitForChats(
      workspaceId,
      (rows) => {
        const child = rows.find((row) => row.opencodeSessionId === childSession.id);
        const nested = rows.find((row) => row.opencodeSessionId === grandchild.id);
        return Boolean(child && nested && child.parentChatId === parent.body.id && nested.parentChatId === child.id && child.title === "查目录");
      },
    );
    assert(!family.some((row) => row.opencodeSessionId === stray.id), "a root session Harbor did not create is ignored");
    assert(!family.some((row) => row.opencodeSessionId === fork.id), "a fork is not a sub-chat");
    const child = family.find((row) => row.opencodeSessionId === childSession.id);
    assert(child?.runState === "idle" && child.archivedAt == null, `child row ${JSON.stringify(child)}`);
    const opened = await request(`/api/chats/${child?.id}/messages`);
    assert(opened.status === 200 && Array.isArray(opened.body.data), `child transcript ${opened.status}`);
    const replay = await oc.session.create({ id: childSession.id, parentID: parentSessionId, title: "查目录" });
    assert(replay.id === childSession.id, "recreating a child session returns the same session");
    await new Promise((resolve) => setTimeout(resolve, 400));
    const copies = (await listChats(workspaceId)).filter((row) => row.opencodeSessionId === childSession.id);
    assert(copies.length === 1, `one harbor row per child session, got ${copies.length}`);

    await oc.session.update({ sessionID: parentSessionId, archived: true });
    await waitForChats(
      workspaceId,
      (rows) => !rows.some((row) => [parentSessionId, childSession.id, grandchild.id].includes(row.opencodeSessionId)),
    );
    const archived = await listChats(workspaceId, true);
    const archivedParent = archived.find((row) => row.id === parent.body.id);
    const archivedChild = archived.find((row) => row.opencodeSessionId === childSession.id);
    const archivedGrand = archived.find((row) => row.opencodeSessionId === grandchild.id);
    assert(Boolean(archivedParent?.archivedAt), "archiving the parent writes archived_at");
    assert(archivedChild?.archivedAt == null && archivedChild?.parentChatId === parent.body.id, "a child stays unarchived under the parent");
    assert(archivedGrand?.archivedAt == null && archivedGrand?.parentChatId === child?.id, "a grandchild stays nested and unarchived");

    await oc.session.update({ sessionID: parentSessionId, archived: false });
    await waitForChats(workspaceId, (rows) => rows.some((row) => row.opencodeSessionId === grandchild.id && row.parentChatId === child?.id));

    await oc.session.remove({ sessionID: parentSessionId });
    parentSessionId = null;
    await waitForChats(
      workspaceId,
      (rows) => !rows.some((row) => [parent.body.id, child?.id, archivedGrand?.id].includes(row.id)),
      true,
    );
    const gone = await request(`/api/chats/${child?.id}`);
    assert(gone.status === 404, `deleted child is gone ${gone.status}`);
  } finally {
    if (parentSessionId) await oc.session.remove({ sessionID: parentSessionId }).catch(() => undefined);
    if (forkId) await oc.session.remove({ sessionID: forkId }).catch(() => undefined);
    await oc.session.remove({ sessionID: stray.id }).catch(() => undefined);
  }
}

async function assertSettings(workspaceId: string, userId: string) {
  const { and, eq } = await import("drizzle-orm");
  const { db } = await import("./db.js");
  const { members, settings } = await import("@harbor/db");
  const where = and(eq(members.workspaceId, workspaceId), eq(members.userId, userId));
  const userWhere = and(eq(settings.scope, "user"), eq(settings.scopeId, userId), eq(settings.key, "transcript.reasoning"));
  const otherId = "00000000-0000-4000-8000-000000000099";
  const existing = await db.select({ value: settings.value }).from(settings).where(userWhere);
  try {
    const initial = await request("/api/settings/user");
    assert(initial.status === 200 && initial.body.scope === "user", `user settings ${initial.status}`);
    assert(Object.keys(initial.body.settings).join() === "transcript.reasoning", "user settings only return the catalog key");
    const saved = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open: true } }),
    });
    assert(saved.status === 200 && saved.body.settings["transcript.reasoning"].open === true, `save reasoning ${saved.status} ${JSON.stringify(saved.body)}`);
    const again = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open: true } }),
    });
    assert(again.status === 200 && again.body.settings["transcript.reasoning"].open === true, "writing the same setting again stays one value");
    const rows = await db.select({ key: settings.key }).from(settings).where(userWhere);
    assert(rows.length === 1, `reasoning is stored once, got ${rows.length}`);
    const secret = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "provider.apiKey", value: { apiKey: "not-a-real-credential" } }),
    });
    assert(secret.status === 400, `provider secret is not a setting ${secret.status}`);
    const extra = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open: true, token: "no" } }),
    });
    assert(extra.status === 400, `reasoning rejects extra fields ${extra.status}`);
    const wrongScope = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "nope" } }),
    });
    assert(wrongScope.status === 400, `workspace key on user settings ${wrongScope.status}`);

    const blank = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(blank.status === 200 && blank.body.scope === "workspace" && blank.body.settings["header.note"].text === "", `workspace settings ${blank.status} ${JSON.stringify(blank.body)}`);
    const noted = await request(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "  成员能看见  " } }),
    });
    assert(noted.status === 200 && noted.body.settings["header.note"].text === "成员能看见", `save note ${noted.status} ${JSON.stringify(noted.body)}`);
    const tooLong = await request(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "x".repeat(81) } }),
    });
    assert(tooLong.status === 400, `note length ${tooLong.status}`);
    const stillNoted = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(stillNoted.body.settings["header.note"].text === "成员能看见", "a rejected note does not replace the saved one");
    const userKey = await request(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open: true } }),
    });
    assert(userKey.status === 400, `user key on workspace settings ${userKey.status}`);
    const absent = await request(`/api/workspaces/${crypto.randomUUID()}/settings`);
    assert(absent.status === 404, `missing workspace settings ${absent.status}`);
    const absentWrite = await request(`/api/workspaces/${crypto.randomUUID()}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "x" } }),
    });
    assert(absentWrite.status === 404, `missing workspace write ${absentWrite.status}`);

    await db.delete(settings).where(userWhere);
    await db.delete(settings).where(and(eq(settings.scope, "user"), eq(settings.scopeId, otherId)));
    await db.insert(settings).values({ scope: "user", scopeId: otherId, key: "transcript.reasoning", value: { open: true } });
    const hiddenUser = await request("/api/settings/user");
    assert(hiddenUser.status === 200 && hiddenUser.body.settings["transcript.reasoning"].open === false, "another user's setting is not readable");
    await db.delete(settings).where(and(eq(settings.scope, "workspace"), eq(settings.scopeId, workspaceId), eq(settings.key, "not.in.catalog")));
    await db.insert(settings).values({ scope: "workspace", scopeId: workspaceId, key: "not.in.catalog", value: { ignored: true } });
    const hiddenWorkspace = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(!("not.in.catalog" in hiddenWorkspace.body.settings) && !JSON.stringify(hiddenWorkspace.body).includes("ignored"), "unknown workspace json is not returned");

    await db.update(members).set({ role: "editor" }).where(where);
    const editorRead = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(editorRead.status === 200 && editorRead.body.settings["header.note"].text === "成员能看见", `editor reads the note ${editorRead.status}`);
    assert(Object.keys(editorRead.body.settings).join() === "header.note", "an editor only receives interface settings");
    const editorWrite = await request(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "改不了" } }),
    });
    assert(editorWrite.status === 403, `editor write ${editorWrite.status}`);
    const editorUser = await request("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open: true } }),
    });
    assert(editorUser.status === 200 && editorUser.body.settings["transcript.reasoning"].open === true, "an editor can write their own user setting");
    const unchanged = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(unchanged.body.settings["header.note"].text === "成员能看见", "an editor write does not change the note");

    await db.update(members).set({ role: "viewer" }).where(where);
    const viewerRead = await request(`/api/workspaces/${workspaceId}/settings`);
    assert(viewerRead.status === 200 && viewerRead.body.settings["header.note"].text === "成员能看见", `viewer reads the note ${viewerRead.status}`);
    const viewerWrite = await request(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text: "也改不了" } }),
    });
    assert(viewerWrite.status === 403, `viewer write ${viewerWrite.status}`);
    const viewerUser = await request("/api/settings/user");
    assert(viewerUser.status === 200 && !("header.note" in viewerUser.body.settings), "a viewer does not see workspace settings on the user route");
  } finally {
    await db.update(members).set({ role: "owner" }).where(where);
    await db.delete(settings).where(and(eq(settings.scope, "user"), eq(settings.scopeId, otherId)));
    await db.delete(settings).where(and(eq(settings.scope, "workspace"), eq(settings.scopeId, workspaceId), eq(settings.key, "not.in.catalog")));
    await db.delete(settings).where(userWhere);
    const previous = existing[0]?.value;
    if (previous && typeof previous === "object") {
      await db.insert(settings).values({ scope: "user", scopeId: userId, key: "transcript.reasoning", value: previous });
    }
  }
}

async function assertTasks(workspaceId: string, chatId: string, userId: string) {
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
  await assertViewerCannotWrite(workspaceId, chatId, created.body.id, userId);
}

async function assertPeople(
  workspaceId: string,
  chatId: string,
  owner: { id: string; name: string },
  originalClientId: string,
) {
  const { db } = await import("./db.js");
  const { eq } = await import("drizzle-orm");
  const { promptAccepts } = await import("@harbor/db");
  const original = await db.select().from(promptAccepts).where(eq(promptAccepts.id, originalClientId)).limit(1);
  assert(original[0]?.actorId === owner.id, `prompt_accepts actor ${original[0]?.actorId}`);

  const guestEmail = `guest-${crypto.randomUUID()}@harbor.local`;
  const guestLogin = await request("/api/login", {
    method: "POST",
    body: JSON.stringify({ email: guestEmail, name: "Guest" }),
  });
  assert(guestLogin.status === 200 && guestLogin.body?.id && guestLogin.cookie.startsWith("harbor_user="), `guest login ${guestLogin.status}`);
  const guest = guestLogin.body as { id: string; email: string; name: string };
  const guestJar = guestLogin.cookie;
  const hiddenList = await request("/api/workspaces", undefined, guestJar);
  assert(
    hiddenList.status === 200 && !hiddenList.body.some((item: { id?: string }) => item.id === workspaceId),
    "a person outside the workspace does not see it",
  );
  const hidden = await request(`/api/workspaces/${workspaceId}/chats`, undefined, guestJar);
  assert(hidden.status === 404, `guest chats before invite ${hidden.status}`);
  const hiddenMembers = await request(`/api/workspaces/${workspaceId}/members`, undefined, guestJar);
  assert(hiddenMembers.status === 404, `guest members before invite ${hiddenMembers.status}`);

  const badRole = await request(`/api/workspaces/${workspaceId}/members`, {
    method: "POST",
    body: JSON.stringify({ email: guestEmail, role: "admin" }),
  });
  assert(badRole.status === 400, `bad role ${badRole.status}`);
  const invite = await request(`/api/workspaces/${workspaceId}/members`, {
    method: "POST",
    body: JSON.stringify({ email: guestEmail, role: "editor" }),
  });
  assert(invite.status === 200 && invite.body.userId === guest.id && invite.body.role === "editor", `invite ${invite.status} ${JSON.stringify(invite.body)}`);
  const duplicate = await request(`/api/workspaces/${workspaceId}/members`, {
    method: "POST",
    body: JSON.stringify({ email: guestEmail, role: "viewer" }),
  });
  assert(duplicate.status === 409, `invite again ${duplicate.status}`);
  const guestInvite = await request(
    `/api/workspaces/${workspaceId}/members`,
    { method: "POST", body: JSON.stringify({ email: `other-${crypto.randomUUID()}@harbor.local`, role: "viewer" }) },
    guestJar,
  );
  assert(guestInvite.status === 403, `editor invite ${guestInvite.status}`);
  const seen = await request(`/api/workspaces/${workspaceId}/chats`, undefined, guestJar);
  assert(seen.status === 200, `editor chats ${seen.status}`);
  const members = await request(`/api/workspaces/${workspaceId}/members`, undefined, guestJar);
  assert(
    members.status === 200 &&
      members.body.some((item: { userId?: string; role?: string }) => item.userId === guest.id && item.role === "editor") &&
      members.body.some((item: { role?: string }) => item.role === "owner"),
    `members ${members.status} ${JSON.stringify(members.body)}`,
  );

  await expectSubscribed(cookie, chatId);
  await expectSubscribed(guestJar, chatId);

  const guestClientId = crypto.randomUUID();
  const sent = await request(
    `/api/chats/${chatId}/prompts`,
    { method: "POST", body: JSON.stringify({ clientId: guestClientId, text: "Hello from the other person." }) },
    guestJar,
  );
  assert(sent.status === 200 && sent.body.opencodeMessageId, `guest prompt ${sent.status} ${JSON.stringify(sent.body)}`);
  const replay = await request(
    `/api/chats/${chatId}/prompts`,
    { method: "POST", body: JSON.stringify({ clientId: guestClientId, text: "Hello from the other person." }) },
    guestJar,
  );
  assert(replay.status === 200 && replay.body.opencodeMessageId === sent.body.opencodeMessageId, "a second sender still replays the same clientId");
  const guestRow = await db.select().from(promptAccepts).where(eq(promptAccepts.id, guestClientId)).limit(1);
  assert(guestRow[0]?.actorId === guest.id, `guest actor ${guestRow[0]?.actorId}`);
  const transcript = await request(`/api/chats/${chatId}/messages`, undefined, guestJar);
  const guestMessages = (transcript.body.data ?? []).filter(
    (message: { metadata?: { harborClientId?: string; actorId?: string } }) => message.metadata?.harborClientId === guestClientId,
  );
  const ownerMessage = (transcript.body.data ?? []).find(
    (message: { metadata?: { harborClientId?: string; actorId?: string } }) => message.metadata?.harborClientId === originalClientId,
  );
  assert(guestMessages.length === 1 && guestMessages[0]?.metadata?.actorId === guest.id, "the other person's message names them");
  assert(ownerMessage?.metadata?.actorId === owner.id, "the first sender is still named");
  assert(transcript.body.actors?.[guest.id]?.name === "Guest" && transcript.body.actors?.[owner.id]?.name === owner.name, "the transcript lists both names");

  const demoted = await request(`/api/workspaces/${workspaceId}/members/${guest.id}`, {
    method: "POST",
    body: JSON.stringify({ role: "viewer" }),
  });
  assert(demoted.status === 200 && demoted.body.role === "viewer", `demote ${demoted.status} ${JSON.stringify(demoted.body)}`);
  const denied = await request(
    `/api/chats/${chatId}/prompts`,
    { method: "POST", body: JSON.stringify({ clientId: crypto.randomUUID(), text: "viewers cannot send" }) },
    guestJar,
  );
  assert(denied.status === 403, `viewer prompt ${denied.status}`);
  const viewerRole = await request(
    `/api/workspaces/${workspaceId}/members/${owner.id}`,
    { method: "POST", body: JSON.stringify({ role: "editor" }) },
    guestJar,
  );
  assert(viewerRole.status === 403, `viewer role change ${viewerRole.status}`);
  const readable = await request(`/api/chats/${chatId}/messages`, undefined, guestJar);
  assert(readable.status === 200, `viewer can still read ${readable.status}`);
  const demoteSelf = await request(`/api/workspaces/${workspaceId}/members/${owner.id}`, {
    method: "POST",
    body: JSON.stringify({ role: "editor" }),
  });
  assert(demoteSelf.status === 409, `last owner demote ${demoteSelf.status}`);
  const removeSelf = await request(`/api/workspaces/${workspaceId}/members/${owner.id}`, { method: "DELETE" });
  assert(removeSelf.status === 409, `last owner remove ${removeSelf.status}`);
  const removed = await request(`/api/workspaces/${workspaceId}/members/${guest.id}`, { method: "DELETE" });
  assert(removed.status === 204, `remove ${removed.status}`);
  const gone = await request(`/api/workspaces/${workspaceId}/chats`, undefined, guestJar);
  assert(gone.status === 404, `removed member ${gone.status}`);
  const stopped = await request(`/api/chats/${chatId}/interrupt`, { method: "POST", body: "{}" });
  assert(stopped.status === 200, `interrupt after the other sender ${stopped.status}`);
  const idle = await request(`/api/chats/${chatId}`);
  assert(idle.body.runState === "idle", `run_state after the other sender is ${idle.body.runState}`);
}

async function expectSubscribed(jar: string, chatId: string) {
  const socket = openSocket(jar);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("member socket open timed out")), 2000);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      socket.send(JSON.stringify({ chats: [chatId], afterSeq: 0 }));
      resolve();
    });
    socket.addEventListener("error", () => reject(new Error("member socket failed")));
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert(socket.readyState === WebSocket.OPEN, "a member stays subscribed to the chat");
  socket.close();
}

async function assertViewerCannotWrite(workspaceId: string, chatId: string, taskId: string, userId: string) {
  const { db, sql } = await import("./db.js");
  const { and, eq } = await import("drizzle-orm");
  const { members } = await import("@harbor/db");
  const where = and(eq(members.workspaceId, workspaceId), eq(members.userId, userId));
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
