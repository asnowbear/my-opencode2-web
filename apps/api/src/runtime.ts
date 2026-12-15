import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { eq, inArray } from "drizzle-orm";
import { chats, type RunState } from "@harbor/db";
import { bindClient, createClient, resolveOpencodeBin, type LiveEvent } from "@harbor/opencode";
import { publish } from "./bus.js";
import { db } from "./db.js";
import { env, opencodeBaseUrl } from "./env.js";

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
        void db.update(chats).set({ runState: "unavailable" }).where(inArray(chats.runState, ["idle", "running"]));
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
      await db.update(chats).set({ runState: "idle" }).where(eq(chats.runState, "unavailable"));
      startEvents();
    }
  } catch (error) {
    const wasHealthy = status.healthy;
    status.healthy = false;
    status.lastError = error instanceof Error ? error.message : String(error);
    if (wasHealthy) {
      stopEvents?.abort();
      await db.update(chats).set({ runState: "unavailable" }).where(inArray(chats.runState, ["idle", "running"]));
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
    await db.update(chats).set({ runState: "idle" }).where(eq(chats.runState, "unavailable"));
    return;
  }
  if (event.kind === "location.shutdown") {
    await db.update(chats).set({ runState: "unavailable" });
    return;
  }
  if (!("sessionID" in event) || !event.sessionID) return;
  const rows = await db.select().from(chats).where(eq(chats.opencodeSessionId, event.sessionID)).limit(1);
  const chat = rows[0];
  if (!chat) return;
  const now = new Date();

  if (event.kind === "run") {
    if (event.onlyIfRunning && chat.runState !== "running") return;
    const next: { runState: RunState; lastEventAt: Date; outcome?: string | null; agent?: string; modelProvider?: string; modelId?: string } = {
      runState: event.runState,
      lastEventAt: now,
    };
    if (event.setOutcome) next.outcome = event.outcome;
    if (event.runState === "running" || event.runState === "idle") {
      const session = await opencode().getSession(event.sessionID).catch(() => null);
      if (session?.agent) next.agent = session.agent;
      if (session?.model?.providerID) next.modelProvider = session.model.providerID;
      if (session?.model?.id) next.modelId = session.model.id;
    }
    await db.update(chats).set(next).where(eq(chats.id, chat.id));
    publish({
      seq: null,
      chatId: chat.id,
      type: "run_state",
      payload: { runState: event.runState, outcome: event.setOutcome ? event.outcome : chat.outcome },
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
  publish({ seq: null, chatId: chat.id, type, payload: event });
}
