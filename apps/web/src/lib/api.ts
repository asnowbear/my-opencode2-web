export type RunState = "idle" | "running" | "needs_you" | "failed" | "unavailable";

export type Workspace = {
  id: string;
  name: string;
  slug: string;
  rootPath: string;
  role: string;
};

export type Chat = {
  id: string;
  workspaceId: string;
  opencodeSessionId: string;
  title: string | null;
  agent: string | null;
  modelProvider: string | null;
  modelId: string | null;
  runState: RunState;
  outcome: string | null;
};

export type PendingPrompt = {
  clientId: string;
  opencodeMessageId: string | null;
  text: string | null;
};

export type Part = { type: string; text?: string; name?: string; id?: string; state?: { status?: string } };

export type TranscriptMessage = {
  id: string;
  type: string;
  text?: string;
  content?: Part[];
  metadata?: { harborClientId?: string };
  agent?: string;
  previous?: string;
  model?: { id?: string; providerID?: string };
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.tag ?? body.error ?? response.statusText), { status: response.status, body });
  return body as T;
}

export const harborApi = {
  health: () => api<{ opencode: { healthy: boolean; version: string | null; lastError: string | null } }>("/api/health"),
  workspaces: () => api<Workspace[]>("/api/workspaces"),
  createWorkspace: (name: string, rootPath: string) =>
    api<Workspace>("/api/workspaces", { method: "POST", body: JSON.stringify({ name, rootPath }) }),
  chats: (workspaceId: string) => api<Chat[]>(`/api/workspaces/${workspaceId}/chats`),
  createChat: (workspaceId: string) => api<Chat>(`/api/workspaces/${workspaceId}/chats`, { method: "POST", body: "{}" }),
  chat: (chatId: string) => api<Chat & { pending: PendingPrompt[] }>(`/api/chats/${chatId}`),
  messages: (chatId: string) => api<{ data: TranscriptMessage[] }>(`/api/chats/${chatId}/messages`),
  agents: (workspaceId: string) => api<{ id: string; name: string; description: string | null }[]>(`/api/workspaces/${workspaceId}/agents`),
  models: (workspaceId: string) => api<{ id: string; providerID: string; name: string }[]>(`/api/workspaces/${workspaceId}/models`),
  prompt: (chatId: string, body: { clientId: string; text: string; delivery?: "steer" | "queue" }) =>
    api<{ clientId: string; opencodeMessageId: string; delivery: string; runState: RunState }>(`/api/chats/${chatId}/prompts`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  interrupt: (chatId: string) => api(`/api/chats/${chatId}/interrupt`, { method: "POST", body: "{}" }),
  setAgent: (chatId: string, agent: string) => api(`/api/chats/${chatId}/agent`, { method: "POST", body: JSON.stringify({ agent }) }),
  setModel: (chatId: string, model: { providerID: string; id: string }) =>
    api(`/api/chats/${chatId}/model`, { method: "POST", body: JSON.stringify(model) }),
};
