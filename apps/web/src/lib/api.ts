export type RunState = "idle" | "running" | "needs_you" | "failed" | "unavailable";
export type WaitKind = "permission" | "question";

export type AskField = {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  title: string | null;
  description: string | null;
  required: boolean;
  custom: boolean;
  options: { value: string; label: string; description: string | null }[];
  url: string | null;
  when: { key: string; op: "eq" | "neq"; value: string | number | boolean }[];
};

export type PendingAsk =
  | { kind: "permission"; id: string; action: string; resources: string[]; message: string | null }
  | { kind: "question"; id: string; title: string; fields: AskField[] };

export type Decision =
  | { kind: "permission"; id: string; decision: "once" | "always" | "reject" }
  | { kind: "question"; id: string; dismiss: true }
  | { kind: "question"; id: string; answer: Record<string, string | number | boolean | string[]> };

export type Workspace = {
  id: string;
  name: string;
  slug: string;
  rootPath: string;
  role: MemberRole;
};

export type TaskMark = "completed" | "cancelled" | null;

export type Task = {
  id: string;
  workspaceId: string;
  chatId: string;
  mark: TaskMark;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  chat: {
    id: string;
    title: string | null;
    runState: RunState;
    waitKind: WaitKind | null;
    outcome: string | null;
  };
};

export type Chat = {
  id: string;
  workspaceId: string;
  opencodeSessionId: string;
  parentChatId: string | null;
  title: string | null;
  agent: string | null;
  modelProvider: string | null;
  modelId: string | null;
  runState: RunState;
  waitKind: WaitKind | null;
  outcome: string | null;
};

export type PendingPrompt = {
  clientId: string;
  opencodeMessageId: string | null;
  text: string | null;
};

export type Part = { type: string; text?: string; name?: string; id?: string; state?: { status?: string } };

export type User = { id: string; email: string; name: string };

export type MemberRole = "owner" | "editor" | "viewer";

export type Member = { userId: string; email: string; name: string; role: MemberRole };

export type TranscriptMessage = {
  id: string;
  type: string;
  text?: string;
  content?: Part[];
  metadata?: { harborClientId?: string; actorId?: string };
  agent?: string;
  previous?: string;
  model?: { id?: string; providerID?: string };
};

export type Transcript = { data: TranscriptMessage[]; actors?: Record<string, { id: string; name: string }> };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
  });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.tag ?? body.error ?? response.statusText), { status: response.status, body });
  return body as T;
}

export type UserSettings = {
  scope: "user";
  settings: {
    "transcript.reasoning": { open: boolean };
  };
};

export type WorkspaceSettings = {
  scope: "workspace";
  settings: {
    "header.note": { text: string };
  };
};

export const harborApi = {
  health: () => api<{ opencode: { healthy: boolean; version: string | null; lastError: string | null } }>("/api/health"),
  me: () => api<User>("/api/me"),
  login: (email: string, name?: string) =>
    api<User>("/api/login", { method: "POST", body: JSON.stringify({ email, name: name?.trim() || undefined }) }),
  logout: () => api<void>("/api/logout", { method: "POST", body: "{}" }),
  workspaces: () => api<Workspace[]>("/api/workspaces"),
  members: (workspaceId: string) => api<Member[]>(`/api/workspaces/${workspaceId}/members`),
  invite: (workspaceId: string, email: string, role: MemberRole) =>
    api<Member>(`/api/workspaces/${workspaceId}/members`, { method: "POST", body: JSON.stringify({ email, role }) }),
  setRole: (workspaceId: string, userId: string, role: MemberRole) =>
    api<Member>(`/api/workspaces/${workspaceId}/members/${userId}`, { method: "POST", body: JSON.stringify({ role }) }),
  removeMember: (workspaceId: string, userId: string) =>
    api<void>(`/api/workspaces/${workspaceId}/members/${userId}`, { method: "DELETE" }),
  createWorkspace: (name: string, rootPath: string) =>
    api<Workspace>("/api/workspaces", { method: "POST", body: JSON.stringify({ name, rootPath }) }),
  chats: (workspaceId: string) => api<Chat[]>(`/api/workspaces/${workspaceId}/chats`),
  tasks: (workspaceId: string) => api<Task[]>(`/api/workspaces/${workspaceId}/tasks`),
  createTask: (workspaceId: string, chatId: string) =>
    api<Task>(`/api/workspaces/${workspaceId}/tasks`, { method: "POST", body: JSON.stringify({ chatId }) }),
  markTask: (taskId: string, mark: "completed" | "cancelled" | "open") =>
    api<Task>(`/api/tasks/${taskId}/mark`, { method: "POST", body: JSON.stringify({ mark }) }),
  createChat: (workspaceId: string) => api<Chat>(`/api/workspaces/${workspaceId}/chats`, { method: "POST", body: "{}" }),
  chat: (chatId: string) => api<Chat & { pending: PendingPrompt[]; ask: PendingAsk | null }>(`/api/chats/${chatId}`),
  messages: (chatId: string) => api<Transcript>(`/api/chats/${chatId}/messages`),
  agents: (workspaceId: string) => api<{ id: string; name: string; description: string | null }[]>(`/api/workspaces/${workspaceId}/agents`),
  models: (workspaceId: string) => api<{ id: string; providerID: string; name: string }[]>(`/api/workspaces/${workspaceId}/models`),
  prompt: (chatId: string, body: { clientId: string; text: string; delivery?: "steer" | "queue" }) =>
    api<{ clientId: string; opencodeMessageId: string; delivery: string; runState: RunState }>(`/api/chats/${chatId}/prompts`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  interrupt: (chatId: string) => api(`/api/chats/${chatId}/interrupt`, { method: "POST", body: "{}" }),
  decide: (chatId: string, body: Decision) => api(`/api/chats/${chatId}/decisions`, { method: "POST", body: JSON.stringify(body) }),
  setAgent: (chatId: string, agent: string) => api(`/api/chats/${chatId}/agent`, { method: "POST", body: JSON.stringify({ agent }) }),
  setModel: (chatId: string, model: { providerID: string; id: string }) =>
    api(`/api/chats/${chatId}/model`, { method: "POST", body: JSON.stringify(model) }),
  userSettings: () => api<UserSettings>("/api/settings/user"),
  workspaceSettings: (workspaceId: string) => api<WorkspaceSettings>(`/api/workspaces/${workspaceId}/settings`),
  setReasoningOpen: (open: boolean) =>
    api<UserSettings>("/api/settings/user", {
      method: "PUT",
      body: JSON.stringify({ key: "transcript.reasoning", value: { open } }),
    }),
  setWorkspaceNote: (workspaceId: string, text: string) =>
    api<WorkspaceSettings>(`/api/workspaces/${workspaceId}/settings`, {
      method: "PUT",
      body: JSON.stringify({ key: "header.note", value: { text } }),
    }),
};
