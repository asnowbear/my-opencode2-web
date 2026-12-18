import { type AnyPgColumn, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const DEV_USER_ID = "00000000-0000-4000-8000-000000000001";

export const runStates = ["idle", "running", "needs_you", "failed", "unavailable"] as const;
export type RunState = (typeof runStates)[number];

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  rootPath: text("root_path").notNull().unique(),
  opencodeProjectId: text("opencode_project_id"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const members = pgTable(
  "members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.userId] })],
);

export const chats = pgTable("chats", {
  id: uuid("id").primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  opencodeSessionId: text("opencode_session_id").notNull().unique(),
  parentChatId: uuid("parent_chat_id").references((): AnyPgColumn => chats.id, { onDelete: "cascade" }),
  title: text("title"),
  agent: text("agent"),
  modelProvider: text("model_provider"),
  modelId: text("model_id"),
  runState: text("run_state").notNull().default("idle"),
  waitKind: text("wait_kind"),
  outcome: text("outcome"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tasks = pgTable("tasks", {
  id: uuid("id").primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  chatId: uuid("chat_id")
    .notNull()
    .unique()
    .references(() => chats.id, { onDelete: "cascade" }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const promptAccepts = pgTable(
  "prompt_accepts",
  {
    id: uuid("id").primaryKey(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id),
    delivery: text("delivery").notNull(),
    opencodeMessageId: text("opencode_message_id"),
    status: text("status").notNull(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("prompt_accepts_chat_id_id").on(table.chatId, table.id)],
);

export const settings = pgTable(
  "settings",
  {
    scope: text("scope").notNull(),
    scopeId: uuid("scope_id").notNull(),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.scopeId, table.key] })],
);
