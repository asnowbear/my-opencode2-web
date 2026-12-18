import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";

const require = createRequire(import.meta.url);

const eventTypes = [
  "location.shutdown",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.delta",
  "session.tool.input.started",
  "session.tool.success",
  "session.tool.failed",
  "session.shell.started",
  "session.shell.ended",
  "session.agent.selected",
  "session.model.selected",
  "session.renamed",
  "session.created",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
] as const;

export type LiveEvent =
  | { kind: "server.connected" }
  | { kind: "location.shutdown" }
  | {
      kind: "run";
      sessionID: string;
      runState: "running" | "idle" | "failed";
      outcome: "succeeded" | "failed" | "interrupted" | null;
      setOutcome: boolean;
      onlyIfRunning: boolean;
    }
  | { kind: "text.delta"; sessionID: string; assistantMessageID: string; delta: string }
  | { kind: "text.ended"; sessionID: string; assistantMessageID: string; text: string }
  | { kind: "reasoning.delta"; sessionID: string; assistantMessageID: string; delta: string }
  | { kind: "tool"; sessionID: string; id: string; name?: string; status: "streaming" | "completed" | "error" }
  | { kind: "shell"; sessionID: string; phase: "started" | "ended" }
  | { kind: "agent"; sessionID: string; agent: string }
  | { kind: "model"; sessionID: string; providerID: string; id: string }
  | { kind: "renamed"; sessionID: string; title: string }
  | {
      kind: "child";
      sessionID: string;
      parentID: string;
      title: string | null;
      agent: string | null;
      providerID: string | null;
      modelID: string | null;
    }
  | { kind: "archived"; sessionID: string }
  | { kind: "unarchived"; sessionID: string }
  | { kind: "deleted"; sessionID: string }
  | { kind: "wait"; sessionID: string; phase: "asked" | "settled"; waitKind: "permission" | "question" };

export type AskOption = { value: string; label: string; description: string | null };
export type AskWhen = { key: string; op: "eq" | "neq"; value: string | number | boolean };
export type AskField = {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  title: string | null;
  description: string | null;
  required: boolean;
  custom: boolean;
  options: AskOption[];
  url: string | null;
  when: AskWhen[];
};
export type PendingAsk =
  | { kind: "permission"; id: string; action: string; resources: string[]; message: string | null }
  | { kind: "question"; id: string; title: string; fields: AskField[] };

const askFieldTypes = new Set<AskField["type"]>(["string", "number", "integer", "boolean", "multiselect", "external"]);

export function isQuestionMetadata(metadata: unknown) {
  return !!metadata && typeof metadata === "object" && (metadata as { kind?: unknown }).kind === "question";
}

type ListedPermission = { id: string; action: string; resources: readonly string[]; message?: string };
type ListedField = {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  custom?: boolean;
  url?: string;
  options?: readonly { value: string; label: string; description?: string }[];
  when?: readonly { key: string; op: string; value: string | number | boolean }[];
};
type ListedForm = { id: string; title: string; metadata?: unknown; fields: readonly ListedField[] };

export function presentAsk(permissions: readonly ListedPermission[], forms: readonly ListedForm[]): PendingAsk | null {
  const permission = permissions[0];
  if (permission) {
    return {
      kind: "permission",
      id: permission.id,
      action: permission.action,
      resources: [...permission.resources],
      message: permission.message ?? null,
    };
  }
  const form = forms.find((item) => isQuestionMetadata(item.metadata));
  if (!form) return null;
  const fields: AskField[] = [];
  for (const field of form.fields) {
    if (!askFieldTypes.has(field.type as AskField["type"])) continue;
    const when: AskWhen[] = [];
    for (const item of field.when ?? []) {
      if (item.op !== "eq" && item.op !== "neq") continue;
      if (typeof item.value !== "string" && typeof item.value !== "number" && typeof item.value !== "boolean") continue;
      when.push({ key: item.key, op: item.op, value: item.value });
    }
    fields.push({
      key: field.key,
      type: field.type as AskField["type"],
      title: field.title ?? null,
      description: field.description ?? null,
      required: field.required === true,
      custom: field.custom === true,
      url: field.url ?? null,
      options: (field.options ?? []).map((option) => ({
        value: option.value,
        label: option.label,
        description: option.description ?? null,
      })),
      when,
    });
  }
  return { kind: "question", id: form.id, title: form.title, fields };
}

export type OpencodeFailure = { tag?: string; status?: number; message: string };

export function readFailure(error: unknown): OpencodeFailure {
  if (!error || typeof error !== "object") return { message: String(error) };
  const value = error as {
    message?: string;
    _tag?: string;
    name?: string;
    cause?: { status?: number };
  };
  const tag = value._tag ?? (value.name && value.name !== "Error" && value.name !== "ClientError" ? value.name : undefined);
  return {
    tag,
    status: value.cause?.status,
    message: value.message ?? "OpenCode request failed",
  };
}

export function isConflict(failure: OpencodeFailure) {
  return failure.status === 409 || failure.tag === "ConflictError" || failure.tag === "SessionBusyError";
}

export function resolveOpencodeBin(override?: string) {
  if (override) return override;
  const pkgJson = require.resolve("@opencode/cli/package.json");
  const root = dirname(pkgJson);
  const pkg = require(pkgJson) as { bin?: { opencode?: string } };
  const binRel = pkg.bin?.opencode ?? "bin/opencode";
  const candidates = [
    join(root, binRel),
    join(root, "bin", "opencode"),
    join(root, "node_modules", "@opencode", "cli-linux-x64", "bin", "opencode"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`OpenCode binary not found. Looked in ${candidates.join(", ")}`);
  return found;
}

export function createClient(baseUrl: string, password: string): OpenCodeClient {
  const basic = Buffer.from(`opencode:${password}`).toString("base64");
  return OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${basic}` },
  });
}

type Metadata = { harborClientId?: string } | undefined;

function clientIdOf(metadata: Metadata) {
  return metadata?.harborClientId;
}

export function bindClient(client: OpenCodeClient) {
  return {
    info: () => client.server.info(),
    createSession(input: { directory: string; agent?: string; model?: { id: string; providerID: string } }) {
      return client.session.create({
        location: { directory: input.directory },
        agent: input.agent,
        model: input.model,
      });
    },
    getSession(sessionID: string) {
      return client.session.get({ sessionID });
    },
    async listChildren(sessionID: string) {
      const items: Awaited<ReturnType<OpenCodeClient["session"]["list"]>>["data"] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await client.session.list({ parentID: sessionID, limit: 100, order: "asc", cursor });
        items.push(...listed.data);
        const next = listed.cursor.next ?? undefined;
        if (!next || next === cursor || listed.data.length === 0) break;
        cursor = next;
      }
      return items;
    },
    async latestAssistant(sessionID: string) {
      const page = await client.message.list({ sessionID, order: "desc", limit: 20 });
      for (const message of page.data) {
        if (message.type === "assistant") {
          return { agent: message.agent, providerID: message.model.providerID, modelID: message.model.id };
        }
      }
      return null;
    },
    listMessages(sessionID: string, cursor?: string) {
      return client.message.list({ sessionID, order: "asc", limit: 100, cursor });
    },
    listAgents(directory: string) {
      return client.agent.list({ location: { directory } });
    },
    listModels(directory: string) {
      return client.model.list({ location: { directory }, types: ["chat"] });
    },
    prompt(input: {
      sessionID: string;
      text: string;
      clientId: string;
      actorId: string;
      delivery?: "steer" | "queue";
      agents?: { name: string }[];
    }) {
      return client.session.prompt({
        sessionID: input.sessionID,
        text: input.text,
        delivery: input.delivery,
        agents: input.agents,
        metadata: { harborClientId: input.clientId, actorId: input.actorId },
      });
    },
    async listUserMarks(sessionID: string) {
      const ids = new Set<string>();
      const clientIds = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await client.message.list(
          cursor ? { sessionID, type: "user", limit: 100, cursor } : { sessionID, type: "user", limit: 100 },
        );
        for (const message of listed.data) {
          if (message.type !== "user") continue;
          ids.add(message.id);
          const mark = clientIdOf(message.metadata as Metadata);
          if (mark) clientIds.add(mark);
        }
        const next = listed.cursor.next ?? undefined;
        if (!next || next === cursor) break;
        cursor = next;
      }
      return { ids, clientIds };
    },
    async listQueueInbox(sessionID: string) {
      const inbox = await client.session.inbox.list({ sessionID });
      const items: { id: string; clientId: string | null; text: string }[] = [];
      for (const item of inbox) {
        if (item.type !== "user") continue;
        items.push({
          id: item.id,
          clientId: clientIdOf(item.payload.metadata as Metadata) ?? null,
          text: item.payload.text,
        });
      }
      return items;
    },
    async findClientMessage(sessionID: string, clientId: string) {
      const inbox = await client.session.inbox.list({ sessionID });
      for (const item of inbox) {
        if (item.type === "user" && clientIdOf(item.payload.metadata as Metadata) === clientId) return item.id;
      }
      const page = await client.message.list({ sessionID, type: "user", order: "desc", limit: 50 });
      for (const message of page.data) {
        if (message.type === "user" && clientIdOf(message.metadata as Metadata) === clientId) return message.id;
      }
      return null;
    },
    interrupt(sessionID: string) {
      return client.session.interrupt({ sessionID, resume: false });
    },
    async countWaits(sessionID: string) {
      const [permissions, forms] = await Promise.all([
        client.permission.list({ sessionID }),
        client.session.form.list({ sessionID }),
      ]);
      return {
        permissions: permissions.length,
        questions: forms.filter((form) => isQuestionMetadata(form.metadata)).length,
      };
    },
    async pendingAsk(sessionID: string) {
      const [permissions, forms] = await Promise.all([
        client.permission.list({ sessionID }),
        client.session.form.list({ sessionID }),
      ]);
      return presentAsk(permissions, forms);
    },
    replyPermission(sessionID: string, requestID: string, decision: "once" | "always" | "reject") {
      return client.permission.reply({ sessionID, requestID, decision });
    },
    replyQuestion(sessionID: string, formID: string, answer: Record<string, string | number | boolean | string[]>) {
      return client.session.form.reply({ sessionID, formID, answer });
    },
    cancelQuestion(sessionID: string, formID: string) {
      return client.session.form.cancel({ sessionID, formID });
    },
    async dismissWaits(sessionID: string) {
      const [permissions, forms] = await Promise.all([
        client.permission.list({ sessionID }).catch(() => []),
        client.session.form.list({ sessionID }).catch(() => []),
      ]);
      await Promise.all([
        ...permissions.map((request) =>
          client.permission.reply({ sessionID, requestID: request.id, decision: "reject" }).catch(() => undefined),
        ),
        ...forms
          .filter((form) => isQuestionMetadata(form.metadata))
          .map((form) => client.session.form.cancel({ sessionID, formID: form.id }).catch(() => undefined)),
      ]);
    },
    switchAgent(sessionID: string, agent: string) {
      return client.session.switchAgent({ sessionID, agent });
    },
    switchModel(sessionID: string, model: { id: string; providerID: string; variant?: string }) {
      return client.session.switchModel({ sessionID, model });
    },
    async *events(signal: AbortSignal): AsyncGenerator<LiveEvent> {
      const stream = client.event.subscribe({ types: [...eventTypes] });
      for await (const event of stream) {
        if (signal.aborted) return;
        const mapped = mapEvent(event as { type: string; data?: Record<string, unknown> });
        if (mapped) yield mapped;
      }
    },
  };
}

export function mapEvent(event: { type: string; data?: Record<string, unknown> }): LiveEvent | null {
  const data = event.data ?? {};
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  switch (event.type) {
    case "server.connected":
      return { kind: "server.connected" };
    case "location.shutdown":
      return { kind: "location.shutdown" };
    case "session.execution.started":
      return { kind: "run", sessionID, runState: "running", outcome: null, setOutcome: false, onlyIfRunning: false };
    case "session.execution.succeeded":
      return { kind: "run", sessionID, runState: "idle", outcome: "succeeded", setOutcome: true, onlyIfRunning: false };
    case "session.execution.failed":
      return { kind: "run", sessionID, runState: "failed", outcome: "failed", setOutcome: true, onlyIfRunning: false };
    case "session.execution.interrupted":
      return { kind: "run", sessionID, runState: "idle", outcome: "interrupted", setOutcome: true, onlyIfRunning: false };
    case "session.idle":
      return { kind: "run", sessionID, runState: "idle", outcome: null, setOutcome: false, onlyIfRunning: true };
    case "session.text.delta":
      return {
        kind: "text.delta",
        sessionID,
        assistantMessageID: String(data.assistantMessageID ?? ""),
        delta: String(data.delta ?? ""),
      };
    case "session.text.ended":
      return {
        kind: "text.ended",
        sessionID,
        assistantMessageID: String(data.assistantMessageID ?? ""),
        text: String(data.text ?? ""),
      };
    case "session.reasoning.delta":
      return {
        kind: "reasoning.delta",
        sessionID,
        assistantMessageID: String(data.assistantMessageID ?? ""),
        delta: String(data.delta ?? ""),
      };
    case "session.tool.input.started":
      return { kind: "tool", sessionID, id: String(data.id ?? ""), name: String(data.name ?? ""), status: "streaming" };
    case "session.tool.success":
      return { kind: "tool", sessionID, id: String(data.id ?? ""), status: "completed" };
    case "session.tool.failed":
      return { kind: "tool", sessionID, id: String(data.id ?? ""), status: "error" };
    case "session.shell.started":
      return { kind: "shell", sessionID, phase: "started" };
    case "session.shell.ended":
      return { kind: "shell", sessionID, phase: "ended" };
    case "session.agent.selected":
      return { kind: "agent", sessionID, agent: String(data.agent ?? "") };
    case "session.model.selected": {
      const model = data.model as { id?: string; providerID?: string } | undefined;
      return { kind: "model", sessionID, providerID: model?.providerID ?? "", id: model?.id ?? "" };
    }
    case "session.renamed":
      return { kind: "renamed", sessionID, title: String(data.title ?? "") };
    case "session.created": {
      const parentID = typeof data.parentID === "string" ? data.parentID : "";
      if (!sessionID || !parentID) return null;
      const model = data.model as { id?: string; providerID?: string } | undefined;
      return {
        kind: "child",
        sessionID,
        parentID,
        title: typeof data.title === "string" && data.title.trim() ? data.title : null,
        agent: typeof data.agent === "string" && data.agent ? data.agent : null,
        providerID: model?.providerID || null,
        modelID: model?.id || null,
      };
    }
    case "session.archived":
      return sessionID ? { kind: "archived", sessionID } : null;
    case "session.unarchived":
      return sessionID ? { kind: "unarchived", sessionID } : null;
    case "session.deleted":
      return sessionID ? { kind: "deleted", sessionID } : null;
    case "session.forked":
      return null;
    case "permission.asked":
      return { kind: "wait", sessionID, phase: "asked", waitKind: "permission" };
    case "permission.replied":
      return { kind: "wait", sessionID, phase: "settled", waitKind: "permission" };
    case "form.created": {
      const form = data.form;
      if (!form || typeof form !== "object") return null;
      const pending = form as { sessionID?: unknown; metadata?: unknown };
      if (!isQuestionMetadata(pending.metadata)) return null;
      return {
        kind: "wait",
        sessionID: typeof pending.sessionID === "string" ? pending.sessionID : "",
        phase: "asked",
        waitKind: "question",
      };
    }
    case "form.replied":
    case "form.cancelled":
      return { kind: "wait", sessionID, phase: "settled", waitKind: "question" };
    default:
      return null;
  }
}
