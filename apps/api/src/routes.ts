import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { chats, members, promptAccepts, settings, tasks, users, workspaces } from "@harbor/db";
import { isConflict, readFailure } from "@harbor/opencode";
import { clearUserCookie, findOrCreateUser, requireUser, userCookie, userIdFromCookie } from "./auth.js";
import { listedChats } from "./children.js";
import { attachChatSocket, parseHello } from "./bus.js";
import { db, sql } from "./db.js";
import { pendingQueues } from "./pending.js";
import { opencode, runtimeStatus } from "./runtime.js";
import {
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
const role = z.enum(["owner", "editor", "viewer"]);
const email = z
  .string()
  .trim()
  .email()
  .max(200)
  .transform((value) => value.toLowerCase());

type SignedIn = { id: string; email: string; name: string };
const signedIn = new WeakMap<FastifyRequest, SignedIn>();

type ListedMessage = {
  type?: string;
  metadata?: { harborClientId?: string; actorId?: string };
};

export async function registerRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (request) => {
    const path = request.url.split("?")[0] ?? "";
    if (path === "/api/health" || path === "/api/login" || path === "/api/logout" || path === "/api/ws") return;
    const user = await requireUser(request.headers.cookie);
    signedIn.set(request, { id: user.id, email: user.email, name: user.name });
  });

  app.get("/api/health", async () => ({ ok: true, opencode: runtimeStatus() }));

  app.post("/api/login", async (request, reply) => {
    const body = z.object({ email, name: z.string().trim().min(1).max(80).optional() }).parse(request.body);
    const user = await findOrCreateUser(body.email, body.name);
    reply.header("set-cookie", userCookie(user.id));
    return { id: user.id, email: user.email, name: user.name };
  });

  app.post("/api/logout", async (_request, reply) => {
    reply.header("set-cookie", clearUserCookie());
    return reply.code(204).send();
  });

  app.get("/api/me", async (request) => actor(request));

  app.post("/api/workspaces", async (request, reply) => {
    const user = actor(request);
    const body = z.object({ name: z.string().trim().min(1).max(80), rootPath: z.string().min(1) }).parse(request.body);
    const rootPath = resolveRoot(body.rootPath);
    const id = randomUUID();
    const slug = await uniqueSlug(body.name);
    const inserted = await db
      .insert(workspaces)
      .values({ id, name: body.name, slug, rootPath, createdBy: user.id })
      .returning();
    await db.insert(members).values({ workspaceId: id, userId: user.id, role: "owner" });
    return reply.code(200).send(inserted[0]);
  });

  app.get("/api/workspaces", async (request) => {
    const user = actor(request);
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
      .innerJoin(members, and(eq(members.workspaceId, workspaces.id), eq(members.userId, user.id)))
      .orderBy(desc(workspaces.createdAt));
  });

  app.post("/api/workspaces/:id/chats", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id, user.id);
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
        createdBy: user.id,
      })
      .returning();
    return inserted[0];
  });

  app.get("/api/workspaces/:id/chats", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    await requireWorkspace(params.id, user.id);
    const query = z
      .object({ archived: z.enum(["true", "false"]).optional(), q: z.string().optional() })
      .parse(request.query);
    const filters = [eq(chats.workspaceId, params.id)];
    if (query.archived !== "true") filters.push(isNull(chats.archivedAt));
    const rows = await db.select().from(chats).where(and(...filters)).orderBy(desc(chats.lastEventAt));
    return listedChats(rows, query.archived === "true", query.q);
  });

  app.get("/api/workspaces/:id/agents", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id, user.id);
    const listed = await opencode().listAgents(workspace.rootPath);
    return listed.data
      .filter((agent) => !agent.hidden && (agent.mode === "primary" || agent.mode === "all"))
      .map((agent) => ({ id: agent.id, name: agent.name, description: agent.description ?? null, mode: agent.mode }));
  });

  app.get("/api/workspaces/:id/models", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const workspace = await requireWorkspace(params.id, user.id);
    const listed = await opencode().listModels(workspace.rootPath);
    return listed.data
      .filter((model) => model.enabled)
      .map((model) => ({ id: model.modelID, providerID: model.providerID, name: model.name }));
  });

  app.get("/api/settings/user", async (request) => {
    const user = actor(request);
    return readSettings("user", user.id, "owner");
  });

  app.put("/api/settings/user", async (request) => {
    const user = actor(request);
    const write = parseSettingWrite("user", request.body);
    await upsertSetting("user", user.id, write.key, write.value);
    return readSettings("user", user.id, "owner");
  });

  app.get("/api/workspaces/:id/settings", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const member = await requireMember(params.id, user.id);
    return readSettings("workspace", params.id, member.role);
  });

  app.put("/api/workspaces/:id/settings", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const write = parseSettingWrite("workspace", request.body);
    const member = await requireMember(params.id, user.id);
    if (!canWriteWorkspace(member.role)) return reply.code(403).send({ error: "forbidden" });
    await upsertSetting("workspace", params.id, write.key, write.value);
    return readSettings("workspace", params.id, member.role);
  });

  app.get("/api/workspaces/:id/members", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    await requireMember(params.id, user.id);
    return listMembers(params.id);
  });

  app.post("/api/workspaces/:id/members", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ email, role }).parse(request.body);
    const member = await requireMember(params.id, user.id);
    if (member.role !== "owner") return reply.code(403).send({ error: "forbidden" });
    const person = await findOrCreateUser(body.email);
    const existing = await db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, params.id), eq(members.userId, person.id)))
      .limit(1);
    if (existing[0]) return reply.code(409).send({ error: "already_member" });
    try {
      await db.insert(members).values({ workspaceId: params.id, userId: person.id, role: body.role });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return reply.code(409).send({ error: "already_member" });
    }
    return { userId: person.id, email: person.email, name: person.name, role: body.role };
  });

  app.post("/api/workspaces/:id/members/:userId", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid, userId: uuid }).parse(request.params);
    const body = z.object({ role }).parse(request.body);
    const member = await requireMember(params.id, user.id);
    if (member.role !== "owner") return reply.code(403).send({ error: "forbidden" });
    const target = await memberRow(params.id, params.userId);
    if (!target) return reply.code(404).send({ error: "member not found" });
    if (target.role === "owner" && body.role !== "owner" && (await ownerCount(params.id)) <= 1) {
      return reply.code(409).send({ error: "last_owner" });
    }
    await db
      .update(members)
      .set({ role: body.role })
      .where(and(eq(members.workspaceId, params.id), eq(members.userId, params.userId)));
    return { ...target, role: body.role };
  });

  app.delete("/api/workspaces/:id/members/:userId", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid, userId: uuid }).parse(request.params);
    const member = await requireMember(params.id, user.id);
    if (member.role !== "owner") return reply.code(403).send({ error: "forbidden" });
    const target = await memberRow(params.id, params.userId);
    if (!target) return reply.code(404).send({ error: "member not found" });
    if (target.role === "owner" && (await ownerCount(params.id)) <= 1) return reply.code(409).send({ error: "last_owner" });
    await db.delete(members).where(and(eq(members.workspaceId, params.id), eq(members.userId, params.userId)));
    return reply.code(204).send();
  });

  app.get("/api/workspaces/:id/tasks", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    await requireWorkspace(params.id, user.id);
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
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ chatId: uuid }).parse(request.body);
    await requireWorkspace(params.id, user.id);
    const chat = await requireChat(body.chatId, user.id);
    if (chat.workspaceId !== params.id) throw notFound("chat not found");
    const member = await requireMember(params.id, user.id);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    const existing = await taskRows(eq(tasks.chatId, chat.id));
    if (existing[0]) return presentTask(existing[0]);
    try {
      await db.insert(tasks).values({
        id: randomUUID(),
        workspaceId: chat.workspaceId,
        chatId: chat.id,
        createdBy: user.id,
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
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ mark: z.enum(["completed", "cancelled", "open"]) }).parse(request.body);
    const rows = await taskRows(eq(tasks.id, params.id));
    const task = rows[0];
    if (!task) throw notFound("task not found");
    const member = await requireMember(task.workspaceId, user.id);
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
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const chat = await requireChat(params.id, user.id);
    const ask = chat.runState === "needs_you" ? await opencode().pendingAsk(chat.opencodeSessionId).catch(() => null) : null;
    return { ...chat, pending: await pendingFor(chat), ask };
  });

  app.get("/api/chats/:id/messages", async (request) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const query = z.object({ cursor: z.string().optional() }).parse(request.query);
    const chat = await requireChat(params.id, user.id);
    const page = await opencode().listMessages(chat.opencodeSessionId, query.cursor);
    const plain = JSON.parse(JSON.stringify(page)) as { data?: ListedMessage[] };
    const presented = await presentMessages(chat.id, plain.data ?? []);
    return { ...plain, ...presented };
  });

  app.post("/api/chats/:id/prompts", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z
      .object({
        clientId: uuid,
        text: z.string().trim().min(1).max(100_000),
        delivery: z.enum(["steer", "queue"]).optional(),
        agents: z.array(z.object({ name: z.string().min(1) })).max(8).optional(),
      })
      .parse(request.body);
    const chat = await requireChat(params.id, user.id);
    const member = await requireMember(chat.workspaceId, user.id);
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
          actorId: user.id,
          delivery,
          status: "accepted",
        });
      }

      try {
        const queued = await opencode().prompt({
          sessionID: chat.opencodeSessionId,
          text: body.text,
          clientId: body.clientId,
          actorId: user.id,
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
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const chat = await requireChat(params.id, user.id);
    const member = await requireMember(chat.workspaceId, user.id);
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
    const user = actor(request);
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
    const chat = await requireChat(params.id, user.id);
    const member = await requireMember(chat.workspaceId, user.id);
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
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ agent: z.string().min(1) }).parse(request.body);
    const chat = await requireChat(params.id, user.id);
    const member = await requireMember(chat.workspaceId, user.id);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    await opencode().switchAgent(chat.opencodeSessionId, body.agent);
    await db.update(chats).set({ agent: body.agent, lastEventAt: new Date() }).where(eq(chats.id, chat.id));
    return reply.code(204).send();
  });

  app.post("/api/chats/:id/model", async (request, reply) => {
    const user = actor(request);
    const params = z.object({ id: uuid }).parse(request.params);
    const body = z.object({ providerID: z.string().min(1), id: z.string().min(1), variant: z.string().optional() }).parse(request.body);
    const chat = await requireChat(params.id, user.id);
    const member = await requireMember(chat.workspaceId, user.id);
    if (member.role === "viewer") return reply.code(403).send({ error: "forbidden" });
    await opencode().switchModel(chat.opencodeSessionId, body);
    await db
      .update(chats)
      .set({ modelProvider: body.providerID, modelId: body.id, lastEventAt: new Date() })
      .where(eq(chats.id, chat.id));
    return reply.code(204).send();
  });

  app.get("/api/ws", { websocket: true }, (socket, request) => {
    const userId = userIdFromCookie(request.headers.cookie);
    if (!userId) {
      socket.close(1008, "unauthenticated");
      return;
    }
    attachChatSocket(
      guardSocket(socket, (chatIds) => chatsVisible(userId, chatIds)),
    );
  });
}

function actor(request: FastifyRequest) {
  const user = signedIn.get(request);
  if (!user) throw Object.assign(new Error("unauthenticated"), { statusCode: 401 });
  return user;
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

async function requireWorkspace(id: string, userId: string) {
  await requireMember(id, userId);
  const rows = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  const workspace = rows[0];
  if (!workspace) {
    const error = new Error("workspace not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  return workspace;
}

async function requireMember(workspaceId: string, userId: string) {
  const rows = await db
    .select()
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
    .limit(1);
  const member = rows[0];
  if (!member) {
    const error = new Error("workspace not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  return member;
}

async function requireChat(id: string, userId: string) {
  const rows = await db.select().from(chats).where(eq(chats.id, id)).limit(1);
  const chat = rows[0];
  if (!chat) {
    const error = new Error("chat not found");
    (error as { statusCode?: number }).statusCode = 404;
    throw error;
  }
  await requireMember(chat.workspaceId, userId);
  return chat;
}

function listMembers(workspaceId: string) {
  return db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      role: members.role,
    })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.workspaceId, workspaceId))
    .orderBy(asc(members.createdAt), asc(users.email));
}

async function memberRow(workspaceId: string, userId: string) {
  const rows = await db
    .select({ userId: users.id, email: users.email, name: users.name, role: members.role })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

async function ownerCount(workspaceId: string) {
  const rows = await db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.role, "owner")));
  return rows.length;
}

async function presentMessages(chatId: string, data: ListedMessage[]) {
  const clientIds = data.flatMap((message) =>
    message.type === "user" && message.metadata?.harborClientId && !message.metadata.actorId ? [message.metadata.harborClientId] : [],
  );
  const byClient = new Map<string, string>();
  if (clientIds.length > 0) {
    const accepts = await db
      .select({ id: promptAccepts.id, actorId: promptAccepts.actorId })
      .from(promptAccepts)
      .where(and(eq(promptAccepts.chatId, chatId), inArray(promptAccepts.id, clientIds)));
    for (const row of accepts) byClient.set(row.id, row.actorId);
  }
  const filled = data.map((message) => {
    if (message.type !== "user" || message.metadata?.actorId) return message;
    const actorId = message.metadata?.harborClientId ? byClient.get(message.metadata.harborClientId) : undefined;
    if (!actorId) return message;
    return { ...message, metadata: { ...message.metadata, actorId } };
  });
  const ids = [
    ...new Set(
      filled.flatMap((message) => {
        const actorId = message.type === "user" ? message.metadata?.actorId : undefined;
        return actorId && uuid.safeParse(actorId).success ? [actorId] : [];
      }),
    ),
  ];
  const people =
    ids.length === 0
      ? []
      : await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  const actors = Object.fromEntries(people.map((person) => [person.id, { id: person.id, name: person.name }]));
  return { data: filled, actors };
}

async function chatsVisible(userId: string, chatIds: string[]) {
  const user = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user[0]) return false;
  const ids = [...new Set(chatIds)];
  if (ids.length === 0) return true;
  const rows = await db
    .select({ id: chats.id })
    .from(chats)
    .innerJoin(members, and(eq(members.workspaceId, chats.workspaceId), eq(members.userId, userId)))
    .where(inArray(chats.id, ids));
  return rows.length === ids.length;
}

function guardSocket(
  socket: {
    bufferedAmount: number;
    send: (data: string) => void;
    close: (code?: number, reason?: string) => void;
    on: (event: "message" | "close", listener: (raw?: unknown) => void) => void;
  },
  allow: (chatIds: string[]) => Promise<boolean>,
) {
  return {
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    send(data: string) {
      socket.send(data);
    },
    close(code?: number, reason?: string) {
      socket.close(code, reason);
    },
    on(event: "message" | "close", listener: (raw?: unknown) => void) {
      if (event === "close") {
        socket.on("close", () => listener());
        return;
      }
      socket.on("message", (raw) => {
        void (async () => {
          let chatsIds: string[];
          try {
            chatsIds = parseHello(raw).chats;
          } catch {
            listener(raw);
            return;
          }
          let allowed = false;
          try {
            allowed = await allow(chatsIds);
          } catch {
            allowed = false;
          }
          if (!allowed) {
            socket.close(1008, "invalid hello");
            return;
          }
          listener(raw);
        })();
      });
    },
  };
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
