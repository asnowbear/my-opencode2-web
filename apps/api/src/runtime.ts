import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { and, eq, inArray } from "drizzle-orm";
import { chats, type RunState } from "@harbor/db";
import { bindClient, createClient, resolveOpencodeBin, type LiveEvent } from "@harbor/opencode";
import { publish } from "./bus.js";
import { adoptedRun } from "./children.js";
import { db } from "./db.js";
import { env, opencodeBaseUrl } from "./env.js";
import { askedKind, chooseWait } from "./wait.js";

export type RuntimeStatus = {
  healthy: boolean;
  version: string | null;
  baseUrl: string;
  lastError: string | null;
};

const status: RuntimeStatus = {
  healthy: false,
  version: null,
  baseUrl: opencodeBaseUrl,
  lastError: null,
};

let child: ChildProcess | null = null;
let client = bindClient(createClient(opencodeBaseUrl, env.opencodePassword));
let stopEvents: AbortController | null = null;
let starting = false;
const pidFile = "/tmp/harbor-opencode.pid";

function pidsOnPort(port: number) {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10) continue;
      const localPort = parts[1]?.split(":")[1];
      if (localPort?.toUpperCase() === hex && (parts[3] === "0A" || parts[3] === "01")) inodes.add(parts[9] ?? "");
    }
  }
  const pids: number[] = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    let fds: string[] = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.startsWith("socket:[") && inodes.has(target.slice(8, -1))) pids.push(Number(pid));
      } catch {
        // fd disappeared
      }
    }
  }
  return [...new Set(pids)].filter((pid) => pid !== process.pid);
}

async function freeOpencodePort() {
  const pids = pidsOnPort(env.opencodePort);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  for (let i = 0; i < 20 && pidsOnPort(env.opencodePort).length > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function runtimeStatus() {
  return status;
}

export function opencode() {
  return client;
}

export async function supervise() {
  const stopChild = () => {
    child?.kill("SIGTERM");
  };
  process.once("SIGINT", stopChild);
  process.once("SIGTERM", stopChild);
  await launch();
  void healthLoop();
}

async function healthLoop() {
  for (;;) {
    await health();
    await new Promise((resolve) => setTimeout(resolve, status.healthy ? 10_000 : 1_000));
  }
}

async function launch() {
  if (starting || child) return;
  starting = true;
  try {
    await freeOpencodePort();
    const bin = resolveOpencodeBin(env.opencodeBin);
    child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(env.opencodePort)], {
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: env.opencodePassword },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk) => {
      process.stdout.write(`[opencode] ${chunk}`);
    });
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(`[opencode] ${chunk}`);
    });
    if (child.pid) writeFileSync(pidFile, String(child.pid));
    child.on("exit", (code) => {
      const wasHealthy = status.healthy;
      status.healthy = false;
      status.lastError = `opencode exited ${code}`;
      child = null;
      try {
        unlinkSync(pidFile);
      } catch {
        // already removed
      }
      stopEvents?.abort();
      if (wasHealthy) {
        void db.update(chats).set({ runState: "unavailable", waitKind: null }).where(inArray(chats.runState, ["idle", "running", "needs_you"]));
      }
      setTimeout(() => {
        void launch();
      }, 1000);
    });
  } catch (error) {
    status.healthy = false;
    status.lastError = error instanceof Error ? error.message : String(error);
    child = null;
    setTimeout(() => {
      void launch();
    }, 3000);
  } finally {
    starting = false;
  }
}

async function health() {
  try {
    const info = await client.info();
    const wasDown = !status.healthy;
    status.healthy = true;
    status.version = info.version;
    status.lastError = null;
    if (wasDown) {
      await db.update(chats).set({ runState: "idle", waitKind: null }).where(eq(chats.runState, "unavailable"));
      startEvents();
    }
  } catch (error) {
    const wasHealthy = status.healthy;
    status.healthy = false;
    status.lastError = error instanceof Error ? error.message : String(error);
    if (wasHealthy) {
      stopEvents?.abort();
      await db.update(chats).set({ runState: "unavailable", waitKind: null }).where(inArray(chats.runState, ["idle", "running", "needs_you"]));
    }
  }
}

function startEvents() {
  stopEvents?.abort();
  const controller = new AbortController();
  stopEvents = controller;
  void pump(controller.signal);
}

async function pump(signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      for await (const event of client.events(signal)) {
        await apply(event);
      }
    } catch (error) {
      if (signal.aborted) return;
      status.lastError = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function apply(event: LiveEvent) {
  if (event.kind === "server.connected") {
    await db.update(chats).set({ runState: "idle", waitKind: null }).where(eq(chats.runState, "unavailable"));
    void adoptChildren();
    return;
  }
  if (event.kind === "location.shutdown") {
    await db.update(chats).set({ runState: "unavailable", waitKind: null });
    return;
  }
  if (event.kind === "child") {
    await attachChild(event);
    return;
  }
  if (!("sessionID" in event) || !event.sessionID) return;
  const rows = await db.select().from(chats).where(eq(chats.opencodeSessionId, event.sessionID)).limit(1);
  const chat = rows[0];
  if (event.kind === "deleted") {
    if (chat) await db.delete(chats).where(eq(chats.id, chat.id));
    return;
  }
  if (!chat) return;
  const now = new Date();
  if (event.kind === "archived" || event.kind === "unarchived") {
    await db
      .update(chats)
      .set({ archivedAt: event.kind === "archived" ? now : null, lastEventAt: now })
      .where(eq(chats.id, chat.id));
    return;
  }

  if (event.kind === "wait") {
    await applyWait(chat, event, now);
    return;
  }

  if (event.kind === "run") {
    if (event.onlyIfRunning && chat.runState !== "running") return;
    const next: { runState: RunState; lastEventAt: Date; waitKind: null; outcome?: string | null; agent?: string; modelProvider?: string; modelId?: string } = {
      runState: event.runState,
      lastEventAt: now,
      waitKind: null,
    };
    if (event.setOutcome) next.outcome = event.outcome;
    if (event.runState === "idle" || event.runState === "failed") {
      const latest = await opencode().latestAssistant(event.sessionID).catch(() => null);
      if (latest?.agent) next.agent = latest.agent;
      if (latest?.providerID) next.modelProvider = latest.providerID;
      if (latest?.modelID) next.modelId = latest.modelID;
    }
    await db.update(chats).set(next).where(eq(chats.id, chat.id));
    publish({
      chatId: chat.id,
      type: "run_state",
      payload: { runState: event.runState, outcome: event.setOutcome ? event.outcome : chat.outcome, waitKind: null },
    });
    return;
  }

  if (event.kind === "agent") {
    await db.update(chats).set({ agent: event.agent, lastEventAt: now }).where(eq(chats.id, chat.id));
    return;
  }
  if (event.kind === "model") {
    await db
      .update(chats)
      .set({ modelProvider: event.providerID, modelId: event.id, lastEventAt: now })
      .where(eq(chats.id, chat.id));
    return;
  }
  if (event.kind === "renamed" && event.title) {
    await db.update(chats).set({ title: event.title, lastEventAt: now }).where(eq(chats.id, chat.id));
    return;
  }

  const type =
    event.kind === "text.delta"
      ? "text.delta"
      : event.kind === "text.ended"
        ? "text.ended"
        : event.kind === "reasoning.delta"
          ? "reasoning.delta"
          : event.kind === "tool"
            ? "tool"
            : event.kind === "shell"
              ? "shell"
              : null;
  if (!type) return;
  publish({ chatId: chat.id, type, payload: event });
}

async function attachChild(event: Extract<LiveEvent, { kind: "child" }>) {
  const parents = await db.select().from(chats).where(eq(chats.opencodeSessionId, event.parentID)).limit(1);
  const parent = parents[0];
  if (!parent) return;
  await db
    .insert(chats)
    .values({
      id: randomUUID(),
      workspaceId: parent.workspaceId,
      opencodeSessionId: event.sessionID,
      parentChatId: parent.id,
      title: event.title,
      agent: event.agent,
      modelProvider: event.providerID,
      modelId: event.modelID,
      runState: "idle",
      createdBy: parent.createdBy,
    })
    .onConflictDoNothing({ target: chats.opencodeSessionId });
}

let adopting: Promise<void> | null = null;

function adoptChildren() {
  if (adopting) return adopting;
  adopting = walkChildren()
    .catch(() => undefined)
    .finally(() => {
      adopting = null;
    });
  return adopting;
}

async function walkChildren() {
  const known = new Map((await db.select().from(chats)).map((chat) => [chat.opencodeSessionId, chat]));
  const queue = [...known.values()];
  const walked = new Set<string>();
  while (queue.length > 0) {
    const parent = queue.shift();
    if (!parent || walked.has(parent.opencodeSessionId)) continue;
    walked.add(parent.opencodeSessionId);
    let children: Awaited<ReturnType<ReturnType<typeof opencode>["listChildren"]>> = [];
    try {
      children = await opencode().listChildren(parent.opencodeSessionId);
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.parentID !== parent.opencodeSessionId) continue;
      const existing = known.get(child.id);
      if (existing) {
        queue.push(existing);
        continue;
      }
      const waits = await opencode().countWaits(child.id).catch(() => null);
      const run = adoptedRun(child, waits);
      const inserted = await db
        .insert(chats)
        .values({
          id: randomUUID(),
          workspaceId: parent.workspaceId,
          opencodeSessionId: child.id,
          parentChatId: parent.id,
          title: child.title ?? null,
          agent: child.agent ?? null,
          modelProvider: child.model?.providerID ?? null,
          modelId: child.model?.id ?? null,
          runState: run.runState,
          waitKind: run.waitKind,
          outcome: run.outcome,
          archivedAt: run.archivedAt,
          createdBy: parent.createdBy,
        })
        .onConflictDoNothing({ target: chats.opencodeSessionId })
        .returning();
      const row = inserted[0] ?? (await db.select().from(chats).where(eq(chats.opencodeSessionId, child.id)).limit(1))[0];
      if (!row) continue;
      known.set(child.id, row);
      queue.push(row);
    }
  }
}

async function applyWait(chat: typeof chats.$inferSelect, event: Extract<LiveEvent, { kind: "wait" }>, now: Date) {
  if (chat.runState === "unavailable") return;
  if (event.phase === "asked") {
    const waitKind = askedKind(chat.waitKind, event.waitKind);
    if (chat.runState === "needs_you" && chat.waitKind === waitKind) return;
    await db.update(chats).set({ runState: "needs_you", waitKind, lastEventAt: now }).where(eq(chats.id, chat.id));
    publish({
      chatId: chat.id,
      type: "run_state",
      payload: { runState: "needs_you", outcome: chat.outcome, waitKind },
    });
    return;
  }
  if (chat.runState !== "needs_you" && chat.runState !== "running") return;
  let decision: ReturnType<typeof chooseWait> | null = null;
  try {
    decision = chooseWait(await opencode().countWaits(event.sessionID));
  } catch {
    if (chat.runState === "needs_you" && (chat.waitKind === event.waitKind || chat.waitKind == null)) {
      decision = { runState: "running", waitKind: null };
    }
  }
  if (!decision) return;
  if (decision.runState === "running" && chat.runState !== "needs_you") return;
  if (chat.runState === decision.runState && (chat.waitKind ?? null) === decision.waitKind) return;
  const stillWaiting = decision.runState === "running" ? eq(chats.runState, "needs_you") : undefined;
  const updated = await db
    .update(chats)
    .set({ runState: decision.runState, waitKind: decision.waitKind, lastEventAt: now })
    .where(stillWaiting ? and(eq(chats.id, chat.id), stillWaiting) : eq(chats.id, chat.id))
    .returning({ id: chats.id });
  if (updated.length === 0) return;
  publish({
    chatId: chat.id,
    type: "run_state",
    payload: { runState: decision.runState, outcome: chat.outcome, waitKind: decision.waitKind },
  });
}
