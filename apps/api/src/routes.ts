import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, isNull, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { DEV_USER_ID, chats, members, promptAccepts, settings, tasks, workspaces } from "@harbor/db";
import { isConflict, readFailure } from "@harbor/opencode";
import { attachChatSocket } from "./bus.js";
import { db, sql } from "./db.js";
import { pendingQueues } from "./pending.js";
import { opencode, runtimeStatus } from "./runtime.js";
import {
  canReadUserScope,
  canWriteWorkspace,
  memberRole,
  parseSettingWrite,
  presentSettingValues,
  visibleKeys,
  type SettingKey,
  type SettingScope,
} from "./settings.js";
import { isUniqueViolation, taskMark } from "./tasks.js";

const uuid = z.string().uuid();

export async function registerRoutes(app: FastifyInstance) {
  app.get("/api/health", async () => ({ ok: true, opencode: runtimeStatus() }));

  app.post("/api/workspaces", async (request, reply) => {
    const body = z.object({ name: z.string().trim().min(1).max(80), rootPath: z.string().min(1) }).parse(request.body);
    const rootPath = resolveRoot(body.rootPath);
    const id = randomUUID();
    const slug = await uniqueSlug(body.name);
    const inserted = await db
      .insert(workspaces)
      .values({ id, name: body.name, slug, rootPath, createdBy: DEV_USER_ID })
      .returning();
    await db.insert(members).values({ workspaceId: id, userId: DEV_USER_ID, role: "owner" });
    return reply.code(200).send(inserted[0]);
  });

  app.get("/api/workspaces", async () => {
    return db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        slug: workspaces.slug,
        rootPath: workspaces.rootPath,
        opencodeProjectId: workspaces.opencodeProjectId,
        role: members.role,
      })
      .from(workspaces)
      .innerJoin(members, and(eq(members.workspaceId, workspaces.id), eq(members.userId, DEV_USER_ID)))
      .orderBy(desc(workspaces.createdAt));
  });

  app.post("/api/workspaces/:id/chats", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id);
    if (!runtimeStatus().healthy) return reply.code(502).send({ error: "opencode", tag: "unavailable" });
    const session = await opencode().createSession({ directory: workspace.rootPath });
    if (!workspace.opencodeProjectId) {
      await db.update(workspaces).set({ opencodeProjectId: session.projectID }).where(eq(workspaces.id, workspace.id));
    }
    const id = randomUUID();
    const inserted = await db
      .insert(chats)
      .values({
        id,
        workspaceId: workspace.id,
        opencodeSessionId: session.id,
        title: session.title ?? null,
        agent: session.agent ?? null,
        modelProvider: session.model?.providerID ?? null,
        modelId: session.model?.id ?? null,
        runState: "idle",
        createdBy: DEV_USER_ID,
      })
      .returning();
    return inserted[0];
  });

  app.get("/api/workspaces/:id/chats", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    await requireWorkspace(params.id);
    const query = z
      .object({ archived: z.enum(["true", "false"]).optional(), q: z.string().optional() })
      .parse(request.query);
    const filters = [eq(chats.workspaceId, params.id)];
    if (query.archived !== "true") filters.push(isNull(chats.archivedAt));
    if (query.q) filters.push(ilike(chats.title, `%${query.q.replace(/[%_]/g, "")}%`));
    return db.select().from(chats).where(and(...filters)).orderBy(desc(chats.lastEventAt));
  });

  app.get("/api/workspaces/:id/agents", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id);
    const listed = await opencode().listAgents(workspace.rootPath);
    return listed.data
      .filter((agent) => !agent.hidden && (agent.mode === "primary" || agent.mode === "all"))
      .map((agent) => ({ id: agent.id, name: agent.name, description: agent.description ?? null, mode: agent.mode }));
  });

  app.get("/api/workspaces/:id/models", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id);
    const listed = await opencode().listModels(workspace.rootPath);
    return listed.data
      .filter((model) => model.enabled)
      .map((model) => ({ id: model.modelID, providerID: model.providerID, name: model.name }));
  });

  app.get("/api/settings/user", async () => {
    return readSettings("user", currentUserScope(), "owner");
  });

  app.put("/api/settings/user", async (request) => {
    const write = parseSettingWrite("user", request.body);
    const scopeId = currentUserScope();
    await upsertSetting("user", scopeId, write.key, write.value);
    return readSettings("user", scopeId, "owner");
  });

  app.get("/api/workspaces/:id/settings", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const member = await requireMember(params.id);
    return readSettings("workspace", params.id, member.role);
  });

  app.put("/api/workspaces/:id/settings", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const write = parseSettingWrite("workspace", request.body);
    const member = await requireMember(params.id);
    if (!canWriteWorkspace(member.role)) return reply.code(403).send({ error: "forbidden" });
    await upsertSetting("workspace", params.id, write.key, write.value);
    return readSettings("workspace", params.id, member.role);
  });

  app.get("/api/workspaces/:id/tasks", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    await requireWorkspace(params.id);
    const rows = await taskRows(eq(tasks.workspaceId, params.id));
    return rows.map(presentTask).sort((a, b) => {
      const rank = (mark: string | null) => (mark === "completed" ? 1 : mark === "cancelled" ? 2 : 0);
      const byMark = rank(a.mark) - rank(b.mark);
      if (byMark !== 0) return byMark;
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
      return a.id < b.id ? -1 : 1;
    });
  });

  app.post("/api/workspaces/:id/tasks", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ chatId: uuid }).parse(request.body);
    await requireWorkspace(params.id);
    const chat = await requireChat(body.chatId);
    if (chat.workspaceId !== params.id) throw notFound("chat not found");
    const member = await requireMember(params.id);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    const existing = await taskRows(eq(tasks.chatId, chat.id));
    if (existing[0]) return presentTask(existing[0]);
    try {
      await db.insert(tasks).values({
        id: randomUUID(),
        workspaceId: chat.workspaceId,
        chatId: chat.id,
        createdBy: DEV_USER_ID,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const created = await taskRows(eq(tasks.chatId, chat.id));
    const row = created[0];
    if (!row) throw notFound("task not found");
    return presentTask(row);
  });

  app.post("/api/tasks/:id/mark", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ mark: z.enum(["completed", "cancelled", "open"]) }).parse(request.body);
    const rows = await taskRows(eq(tasks.id, params.id));
    const task = rows[0];
    if (!task) throw notFound("task not found");
    const member = await requireMember(task.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    const now = new Date();
    await db
      .update(tasks)
      .set({
        completedAt: body.mark === "completed" ? now : null,
        cancelledAt: body.mark === "cancelled" ? now : null,
      })
      .where(eq(tasks.id, task.id));
    const updated = await taskRows(eq(tasks.id, task.id));
    const row = updated[0];
    if (!row) throw notFound("task not found");
    return presentTask(row);
  });

  app.get("/api/chats/:id", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const chat = await requireChat(params.id);
    const ask = chat.runState === "needs_you" ? await opencode().pendingAsk(chat.opencodeSessionId).catch(() => null) : null;
    return { ...chat, pending: await pendingFor(chat), ask };
  });

  app.get("/api/chats/:id/messages", async (request) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const query = z.object({ cursor: z.string().optional() }).parse(request.query);
    const chat = await requireChat(params.id);
    return opencode().listMessages(chat.opencodeSessionId, query.cursor);
  });

  app.post("/api/chats/:id/prompts", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z
      .object({
        clientId: uuid,
        text: z.string().trim().min(1).max(100_000),
        delivery: z.enum(["steer", "queue"]).optional(),
        agents: z.array(z.object({ name: z.string().min(1) })).max(8).optional(),
      })
      .parse(request.body);
    const chat = await requireChat(params.id);
    const member = await requireMember(chat.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    if (!runtimeStatus().healthy) return reply.code(502).send({ error: "opencode", tag: "unavailable" });

    const key = `${chat.id}:${body.clientId}`;
    const reserved = await sql.reserve();
    try {
      await reserved`select pg_advisory_lock(hashtextextended(${key}, 0))`;
      const existing = await db.select().from(promptAccepts).where(eq(promptAccepts.id, body.clientId)).limit(1);
      const prior = existing[0];
      if (prior && prior.chatId !== chat.id) return reply.code(409).send({ error: "client_id_reused" });
      if (prior?.status === "accepted" && prior.opencodeMessageId) {
        return { clientId: prior.id, opencodeMessageId: prior.opencodeMessageId, delivery: prior.delivery, runState: chat.runState };
      }

      const running = chat.runState === "running" || chat.runState === "needs_you";
      const delivery = !running ? "prompt" : body.delivery === "queue" ? "queue" : "steer";
      if (!prior) {
        await db.insert(promptAccepts).values({
          id: body.clientId,
          chatId: chat.id,
          actorId: DEV_USER_ID,
          delivery,
          status: "accepted",
        });
      }

      try {
        const queued = await opencode().prompt({
          sessionID: chat.opencodeSessionId,
          text: body.text,
          clientId: body.clientId,
          actorId: DEV_USER_ID,
          delivery: delivery === "prompt" ? undefined : delivery,
          agents: body.agents,
        });
        const title = chat.title ?? body.text.slice(0, 80);
        const stayWaiting = chat.runState === "needs_you";
        const runState = stayWaiting ? "needs_you" : "running";
        await db
          .update(promptAccepts)
          .set({ opencodeMessageId: queued.id, status: "accepted", error: null, delivery })
          .where(eq(promptAccepts.id, body.clientId));
        await db
          .update(chats)
          .set({
            runState,
            title,
            lastEventAt: new Date(),
            outcome: stayWaiting ? chat.outcome : null,
          })
          .where(eq(chats.id, chat.id));
        return { clientId: body.clientId, opencodeMessageId: queued.id, delivery, runState };
      } catch (error) {
        const failure = readFailure(error);
        if (isConflict(failure)) {
          const found = await opencode().findClientMessage(chat.opencodeSessionId, body.clientId);
          if (found) {
            await db
              .update(promptAccepts)
              .set({ opencodeMessageId: found, status: "accepted", error: null })
              .where(eq(promptAccepts.id, body.clientId));
            return { clientId: body.clientId, opencodeMessageId: found, delivery, runState: chat.runState };
          }
        }
        await db
          .update(promptAccepts)
          .set({ status: "rejected", error: failure.tag ?? failure.message })
          .where(eq(promptAccepts.id, body.clientId));
        return reply.code(502).send({ error: "opencode", tag: failure.tag ?? "request_failed" });
      }
    } finally {
      await reserved`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
      reserved.release();
    }
  });

  app.post("/api/chats/:id/interrupt", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const chat = await requireChat(params.id);
    const member = await requireMember(chat.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    if (chat.runState === "needs_you") await opencode().dismissWaits(chat.opencodeSessionId);
    const result = await opencode().interrupt(chat.opencodeSessionId);
    await db
      .update(chats)
      .set({ runState: "idle", outcome: "interrupted", waitKind: null, lastEventAt: new Date() })
      .where(eq(chats.id, chat.id));
    return result;
  });

  const answerValue = z.union([z.string().max(10_000), z.number(), z.boolean(), z.array(z.string().max(10_000)).max(32)]);
  app.post("/api/chats/:id/decisions", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z
      .union([
        z.object({
          kind: z.literal("permission"),
          id: z.string().min(1).max(200),
          decision: z.enum(["once", "always", "reject"]),
        }),
        z.object({
          kind: z.literal("question"),
          id: z.string().min(1).max(200),
          dismiss: z.literal(true),
        }),
        z.object({
          kind: z.literal("question"),
          id: z.string().min(1).max(200),
          answer: z.record(answerValue).refine((value) => {
            const keys = Object.keys(value);
            return keys.length > 0 && keys.length <= 32;
          }),
        }),
      ])
      .parse(request.body);
    const chat = await requireChat(params.id);
    const member = await requireMember(chat.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    if (!runtimeStatus().healthy) return reply.code(502).send({ error: "opencode", tag: "unavailable" });
    try {
      if (body.kind === "permission") await opencode().replyPermission(chat.opencodeSessionId, body.id, body.decision);
      else if ("dismiss" in body) await opencode().cancelQuestion(chat.opencodeSessionId, body.id);
      else await opencode().replyQuestion(chat.opencodeSessionId, body.id, body.answer);
    } catch (error) {
      const failure = readFailure(error);
      return reply.code(502).send({ error: "opencode", tag: failure.tag ?? "request_failed" });
    }
    return reply.code(204).send();
  });

  app.post("/api/chats/:id/agent", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ agent: z.string().min(1) }).parse(request.body);
    const chat = await requireChat(params.id);
    const member = await requireMember(chat.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    await opencode().switchAgent(chat.opencodeSessionId, body.agent);
    await db.update(chats).set({ agent: body.agent, lastEventAt: new Date() }).where(eq(chats.id, chat.id));
    return reply.code(204).send();
  });

  app.post("/api/chats/:id/model", async (request, reply) => {
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ providerID: z.string().min(1), id: z.string().min(1), variant: z.string().optional() }).parse(request.body);
    const chat = await requireChat(params.id);
    const member = await requireMember(chat.workspaceId);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    await opencode().switchModel(chat.opencodeSessionId, body);
    await db
      .update(chats)
      .set({ modelProvider: body.providerID, modelId: body.id, lastEventAt: new Date() })
      .where(eq(chats.id, chat.id));
    return reply.code(204).send();
  });

  app.get("/api/ws", { websocket: true }, (socket) => {
    attachChatSocket(socket);
  });
}

function taskRows(where: SQL | undefined) {
  return db
    .select({
      id: tasks.id,
      workspaceId: tasks.workspaceId,
      chatId: tasks.chatId,
      completedAt: tasks.completedAt,
      cancelledAt: tasks.cancelledAt,
      createdAt: tasks.createdAt,
      title: chats.title,
      runState: chats.runState,
      waitKind: chats.waitKind,
      outcome: chats.outcome,
    })
    .from(tasks)
    .innerJoin(chats, eq(chats.id, tasks.chatId))
    .where(where);
}

function presentTask(row: {
  id: string;
  workspaceId: string;
  chatId: string;
  completedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  title: string | null;
  runState: string;
  waitKind: string | null;
  outcome: string | null;
}) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    chatId: row.chatId,
    mark: taskMark(row),
    completedAt: iso(row.completedAt),
    cancelledAt: iso(row.cancelledAt),
    createdAt: row.createdAt.toISOString(),
    chat: {
      id: row.chatId,
      title: row.title,
      runState: row.runState,
      waitKind: row.waitKind,
      outcome: row.outcome,
    },
  };
}

function iso(value: Date | null) {
  return value ? value.toISOString() : null;
}

function notFound(message: string) {
  return Object.assign(new Error(message), { statusCode: 404 });
}

function currentUserScope() {
  const scopeId = DEV_USER_ID;
  if (!canReadUserScope(DEV_USER_ID, scopeId)) throw notFound("setting not found");
  return scopeId;
}

async function readSettings(scope: SettingScope, scopeId: string, role: string) {
  const visible = visibleKeys(scope, memberRole(role));
  const rows =
    visible.length === 0
      ? []
      : await db
          .select({ key: settings.key, value: settings.value })
          .from(settings)
          .where(and(eq(settings.scope, scope), eq(settings.scopeId, scopeId), inArray(settings.key, visible)));
  return { scope, settings: presentSettingValues(scope, memberRole(role), rows) };
}

async function upsertSetting(scope: SettingScope, scopeId: string, key: SettingKey, value: unknown) {
  await db
    .insert(settings)
    .values({ scope, scopeId, key, value })
    .onConflictDoUpdate({
      target: [settings.scope, settings.scopeId, settings.key],
      set: { value },
    });
}

async function pendingFor(chat: { id: string; opencodeSessionId: string }) {
  const accepts = await db
    .select({ id: promptAccepts.id, opencodeMessageId: promptAccepts.opencodeMessageId })
    .from(promptAccepts)
    .where(and(eq(promptAccepts.chatId, chat.id), eq(promptAccepts.delivery, "queue"), eq(promptAccepts.status, "accepted")))
    .orderBy(asc(promptAccepts.createdAt));
  if (accepts.length === 0) return [];
  try {
    const [marks, inbox] = await Promise.all([
      opencode().listUserMarks(chat.opencodeSessionId),
      opencode().listQueueInbox(chat.opencodeSessionId),
    ]);
    return pendingQueues(accepts, marks, inbox);
  } catch {
    return pendingQueues(accepts, { ids: new Set(), clientIds: new Set() }, []);
  }
}

async function requireWorkspace(id: string) {
  await requireMember(id);
  const rows = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  const workspace = rows[0];
  if (!workspace) {
    const error = new Error("workspace not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  return workspace;
}

async function requireMember(workspaceId: string) {
  const rows = await db
    .select()
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, DEV_USER_ID)))
    .limit(1);
  const member = rows[0];
  if (!member) {
    const error = new Error("workspace not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  return member;
}

async function requireChat(id: string) {
  const rows = await db.select().from(chats).where(eq(chats.id, id)).limit(1);
  const chat = rows[0];
  if (!chat) {
    const error = new Error("chat not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  await requireMember(chat.workspaceId);
  return chat;
}

function resolveRoot(input: string) {
  if (!isAbsolute(input)) throw Object.assign(new Error("root_path must be absolute"), { statusCode: 400 });
  let root = input;
  try {
    root = realpathSync(input);
  } catch {
    throw Object.assign(new Error("root_path does not exist"), { statusCode: 400 });
  }
  if (!statSync(root).isDirectory()) throw Object.assign(new Error("root_path must be a directory"), { statusCode: 400 });
  return root;
}

async function uniqueSlug(name: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "workspace";
  for (let i = 0; i < 5; i += 1) {
    const slug = i === 0 ? base : `${base}-${randomUUID().slice(0, 4)}`;
    const existing = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
    if (existing.length === 0) return slug;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}
