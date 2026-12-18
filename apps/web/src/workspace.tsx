import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { harborApi, type AskField, type Chat, type MemberRole, type PendingAsk, type RunState, type TranscriptMessage } from "@/lib/api";
import { applyTextFrame, mergeLiveText, type LiveText } from "@/lib/live";
import { applyLiveTool, toolsInRound, type RoundTool } from "@/lib/tools";

const LIVE_KEY = "harbor.live";

function loadLive(): { seq: number; texts: Record<string, LiveText> } {
  try {
    const raw = sessionStorage.getItem(LIVE_KEY);
    if (!raw) return { seq: 0, texts: {} };
    const parsed = JSON.parse(raw) as { seq?: unknown; texts?: Record<string, LiveText> };
    const seq = typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq > 0 ? parsed.seq : 0;
    const texts = parsed.texts && typeof parsed.texts === "object" ? parsed.texts : {};
    return { seq, texts };
  } catch {
    return { seq: 0, texts: {} };
  }
}

function saveLive(seq: number, texts: Record<string, LiveText>) {
  try {
    const entries = Object.entries(texts).slice(-30);
    sessionStorage.setItem(LIVE_KEY, JSON.stringify({ seq, texts: Object.fromEntries(entries) }));
  } catch {
    // the transcript still comes from the message list
  }
}

const runLabel: Record<RunState, string> = {
  idle: "空闲",
  running: "运行中",
  needs_you: "等你确认",
  failed: "失败",
  unavailable: "离线",
};

function statusLabel(chat: { runState: RunState; waitKind?: string | null }) {
  if (chat.runState !== "needs_you") return runLabel[chat.runState];
  if (chat.waitKind === "permission") return "等你确认 · 等待许可";
  if (chat.waitKind === "question") return "等你确认 · 等待回答";
  return runLabel.needs_you;
}

export function WorkspaceScreen() {
  const params = useParams({ strict: false }) as { workspaceId?: string; chatId?: string };
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workspaces = useQuery({ queryKey: ["workspaces"], queryFn: harborApi.workspaces });
  const health = useQuery({ queryKey: ["health"], queryFn: harborApi.health, refetchInterval: 5000 });
  const me = useQuery({ queryKey: ["me"], queryFn: harborApi.me, retry: false });
  const workspaceId = params.workspaceId ?? workspaces.data?.[0]?.id;
  const chats = useQuery({
    queryKey: ["chats", workspaceId],
    queryFn: () => harborApi.chats(workspaceId!),
    enabled: Boolean(workspaceId),
    refetchInterval: 3000,
  });
  const userSettings = useQuery({ queryKey: ["settings", "user"], queryFn: harborApi.userSettings });
  const workspaceSettings = useQuery({
    queryKey: ["settings", "workspace", workspaceId],
    queryFn: () => harborApi.workspaceSettings(workspaceId!),
    enabled: Boolean(workspaceId),
  });
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const restored = useRef<ReturnType<typeof loadLive> | null>(null);
  if (restored.current === null) restored.current = loadLive();
  const lastSeq = useRef(restored.current.seq);
  const [texts, setTexts] = useState<Record<string, LiveText>>(restored.current.texts);
  const textsRef = useRef(texts);
  const [tools, setTools] = useState<RoundTool[]>([]);
  const chatIdRef = useRef(params.chatId);
  chatIdRef.current = params.chatId;
  const chatIds = chats.data?.map((chat) => chat.id).join(",") ?? "";

  useEffect(() => {
    setTools([]);
  }, [params.chatId]);

  useEffect(() => {
    if (!workspaceId || !chatIds) return;
    let closed = false;
    let socket: WebSocket | null = null;
    let retry = 0;
    let timer = 0;
    const ids = chatIds.split(",").filter(Boolean);
    const connect = () => {
      if (closed) return;
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${protocol}://${location.host}/api/ws`);
      socket.onopen = () => {
        if (closed) return;
        retry = 0;
        socket?.send(JSON.stringify({ chats: ids, afterSeq: lastSeq.current }));
      };
      socket.onmessage = (event) => {
        if (closed) return;
        const frame = JSON.parse(String(event.data)) as {
          seq?: number;
          chatId: string | null;
          type: string;
          payload: {
            runState?: RunState;
            outcome?: string | null;
            waitKind?: string | null;
            assistantMessageID?: string;
            delta?: string;
            text?: string;
            id?: string;
            name?: string;
            status?: string;
            afterSeq?: number;
          };
        };
        if (frame.type === "gap") {
          lastSeq.current = typeof frame.seq === "number" ? frame.seq : 0;
          textsRef.current = {};
          setTexts({});
          setTools([]);
          saveLive(lastSeq.current, {});
          void queryClient.invalidateQueries({ queryKey: ["messages"] });
          void queryClient.invalidateQueries({ queryKey: ["chat"] });
          return;
        }
        if (typeof frame.seq === "number") {
          if (frame.seq <= lastSeq.current) return;
          lastSeq.current = frame.seq;
        }
        if (frame.type === "run_state" && frame.chatId) {
          queryClient.setQueryData<Chat[]>(["chats", workspaceId], (current) =>
            current?.map((chat) =>
              chat.id === frame.chatId
                ? {
                    ...chat,
                    runState: frame.payload.runState ?? chat.runState,
                    outcome: frame.payload.outcome ?? chat.outcome,
                    waitKind:
                      frame.payload.waitKind === undefined
                        ? chat.waitKind
                        : frame.payload.waitKind === "permission" || frame.payload.waitKind === "question"
                          ? frame.payload.waitKind
                          : null,
                  }
                : chat,
            ),
          );
          if (frame.payload.runState && frame.payload.runState !== "running") {
            void queryClient.invalidateQueries({ queryKey: ["messages", frame.chatId] });
            void queryClient.invalidateQueries({ queryKey: ["chat", frame.chatId] });
          }
        }
        if (
          frame.chatId &&
          (frame.type === "text.delta" || frame.type === "text.ended" || frame.type === "reasoning.delta")
        ) {
          const next = applyTextFrame(textsRef.current, {
            chatId: frame.chatId,
            type: frame.type,
            payload: frame.payload,
          });
          textsRef.current = next;
          setTexts(next);
          saveLive(lastSeq.current, next);
          if (frame.type === "text.ended") void queryClient.invalidateQueries({ queryKey: ["messages", frame.chatId] });
        }
        if (frame.type === "tool" && frame.chatId === chatIdRef.current && frame.payload.id) {
          setTools((current) =>
            applyLiveTool(current, {
              id: frame.payload.id!,
              name: frame.payload.name,
              status: frame.payload.status ?? "streaming",
            }),
          );
        }
      };
      socket.onclose = () => {
        if (closed) return;
        const delay = Math.min(1000 * 2 ** retry, 5000);
        retry += 1;
        timer = window.setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      closed = true;
      window.clearTimeout(timer);
      socket?.close();
    };
  }, [workspaceId, chatIds, queryClient]);

  const createChat = useMutation({
    mutationFn: () => harborApi.createChat(workspaceId!),
    onSuccess: async (chat) => {
      await queryClient.invalidateQueries({ queryKey: ["chats", workspaceId] });
      void navigate({ to: "/w/$workspaceId/c/$chatId", params: { workspaceId: workspaceId!, chatId: chat.id } });
    },
  });

  if (!workspaces.data) return <main className="grid h-full place-items-center text-sm text-muted-foreground">正在连接 Harbor</main>;
  if (!workspaceId) return <CreateWorkspace />;
  const workspace = workspaces.data.find((item) => item.id === workspaceId);
  if (!workspace) return <main className="grid h-full place-items-center text-sm text-muted-foreground">这个工作区不存在，或你不在里面。</main>;
  const role = workspace.role;
  const canWrite = role !== "viewer";

  const active = chats.data?.find((chat) => chat.id === params.chatId) ?? null;
  const settingsOpen = pathname === `/w/${workspaceId}/settings`;
  const note = workspaceSettings.data?.settings["header.note"].text ?? "";
  const reasoningOpen = userSettings.data?.settings["transcript.reasoning"].open ?? false;

  async function logout() {
    await harborApi.logout();
    queryClient.setQueryData(["me"], null);
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "me" });
    void navigate({ to: "/" });
  }

  return (
    <div className="grid h-full grid-cols-[260px_minmax(0,1fr)_280px] grid-rows-[48px_minmax(0,1fr)]">
      <header className="col-span-3 flex items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="text-sm font-semibold tracking-wide">Harbor</span>
          <span className="truncate text-xs text-muted-foreground">{workspace.name}</span>
          {note ? <span className="max-w-xs truncate border-l border-border pl-3 text-xs text-muted-foreground">{note}</span> : null}
          <Link
            to="/w/$workspaceId/settings"
            params={{ workspaceId }}
            className={`shrink-0 text-xs ${settingsOpen ? "text-foreground" : "text-muted-foreground"}`}
            aria-current={settingsOpen ? "page" : undefined}
          >
            设置
          </Link>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {health.data?.opencode.healthy ? `OpenCode ${health.data.opencode.version}` : "OpenCode 未就绪"}
          </span>
          <span className="text-xs text-muted-foreground">{me.data?.name}</span>
          <MembersButton workspaceId={workspace.id} role={role} selfId={me.data?.id} />
          <Button type="button" variant="ghost" size="sm" onClick={() => void logout()}>
            退出
          </Button>
        </div>
      </header>
      <aside className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)_minmax(9rem,40%)] overflow-hidden border-r border-border">
        <div className="p-3">
          <Button className="w-full" onClick={() => createChat.mutate()} disabled={!canWrite || createChat.isPending || !health.data?.opencode.healthy}>
            新建聊天
          </Button>
        </div>
        <ScrollArea className="h-full min-h-0">
          <ChatTree chats={chats.data ?? []} workspaceId={workspaceId} activeId={params.chatId} />
        </ScrollArea>
        <TaskRail
          workspaceId={workspaceId}
          chatId={params.chatId}
          chats={chats.data}
          canWrite={canWrite}
        />
      </aside>
      <section className="min-w-0">
        {settingsOpen ? (
          <SettingsPage workspaceId={workspaceId} role={role} />
        ) : active ? (
          <Conversation
            key={active.id}
            chat={active}
            parent={chats.data?.find((item) => item.id === active.parentChatId) ?? null}
            workspaceId={workspaceId}
            texts={texts}
            canWrite={canWrite}
            sender={me.data?.name ?? ""}
            reasoningOpen={reasoningOpen}
          />
        ) : (
          <div className="grid h-full place-items-center text-sm text-muted-foreground">选择一条聊天，或新建一条。</div>
        )}
      </section>
      <RoundAside chat={active} tools={tools} canWrite={canWrite} />
    </div>
  );
}

function ChatTree({ chats, workspaceId, activeId }: { chats: Chat[]; workspaceId: string; activeId?: string }) {
  const ids = new Set(chats.map((chat) => chat.id));
  const roots = chats.filter((chat) => !chat.parentChatId || !ids.has(chat.parentChatId));
  return (
    <ul className="flex flex-col gap-1 px-2 pb-4">
      {roots.map((chat) => (
        <ChatBranch key={chat.id} chat={chat} chats={chats} workspaceId={workspaceId} activeId={activeId} depth={0} seen={new Set()} />
      ))}
    </ul>
  );
}

function ChatBranch({
  chat,
  chats,
  workspaceId,
  activeId,
  depth,
  seen,
}: {
  chat: Chat;
  chats: Chat[];
  workspaceId: string;
  activeId?: string;
  depth: number;
  seen: Set<string>;
}) {
  const trail = new Set(seen);
  trail.add(chat.id);
  const children = chats.filter((item) => item.parentChatId === chat.id && !trail.has(item.id));
  return (
    <li>
      <Link
        to="/w/$workspaceId/c/$chatId"
        params={{ workspaceId, chatId: chat.id }}
        className={`block rounded-md py-2 pr-2 text-sm hover:bg-accent ${chat.id === activeId ? "bg-accent" : ""}`}
        style={{ paddingLeft: 8 + depth * 12 }}
      >
        <div className="truncate">{chat.title || "新聊天"}</div>
        <div className="mt-1 text-xs text-muted-foreground">{depth > 0 ? `子聊天 · ${statusLabel(chat)}` : statusLabel(chat)}</div>
      </Link>
      {children.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {children.map((child) => (
            <ChatBranch key={child.id} chat={child} chats={chats} workspaceId={workspaceId} activeId={activeId} depth={depth + 1} seen={trail} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function Conversation({
  chat,
  parent,
  workspaceId,
  texts,
  canWrite,
  sender,
  reasoningOpen,
}: {
  chat: Chat;
  parent: Chat | null;
  workspaceId: string;
  texts: Record<string, LiveText>;
  canWrite: boolean;
  sender: string;
  reasoningOpen: boolean;
}) {
  const queryClient = useQueryClient();
  const messages = useQuery({ queryKey: ["messages", chat.id], queryFn: () => harborApi.messages(chat.id) });
  const detail = useQuery({ queryKey: ["chat", chat.id], queryFn: () => harborApi.chat(chat.id) });
  const agents = useQuery({ queryKey: ["agents", workspaceId], queryFn: () => harborApi.agents(workspaceId) });
  const models = useQuery({ queryKey: ["models", workspaceId], queryFn: () => harborApi.models(workspaceId) });
  const [text, setText] = useState("");
  const [pending, setPending] = useState<{ clientId: string; text: string; failed?: boolean }[]>([]);
  const bottom = useRef<HTMLDivElement>(null);
  const running = chat.runState === "running" || chat.runState === "needs_you";

  const visiblePending = useMemo(() => {
    const seen = new Set(
      (messages.data?.data ?? []).filter((message) => message.type === "user").map((message) => message.metadata?.harborClientId),
    );
    const merged = new Map<string, { clientId: string; text: string; failed?: boolean }>();
    for (const item of detail.data?.pending ?? []) {
      if (seen.has(item.clientId)) continue;
      merged.set(item.clientId, { clientId: item.clientId, text: item.text ?? "排队中" });
    }
    for (const item of pending) {
      if (seen.has(item.clientId)) continue;
      merged.set(item.clientId, item);
    }
    return [...merged.values()];
  }, [detail.data?.pending, messages.data, pending]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.data, texts, visiblePending]);

  async function send(delivery?: "steer" | "queue") {
    const value = text.trim();
    if (!value) return;
    const clientId = crypto.randomUUID();
    setPending((current) => [...current, { clientId, text: value }]);
    setText("");
    try {
      await harborApi.prompt(chat.id, { clientId, text: value, delivery: running ? delivery ?? "steer" : undefined });
      await queryClient.invalidateQueries({ queryKey: ["chats", workspaceId] });
      await queryClient.invalidateQueries({ queryKey: ["messages", chat.id] });
      await queryClient.invalidateQueries({ queryKey: ["chat", chat.id] });
    } catch {
      setPending((current) => current.map((item) => (item.clientId === clientId ? { ...item, failed: true } : item)));
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        {parent ? (
          <Link
            to="/w/$workspaceId/c/$chatId"
            params={{ workspaceId, chatId: parent.id }}
            className="max-w-40 shrink-0 truncate text-xs text-muted-foreground"
          >
            子聊天 · {parent.title || "新聊天"}
          </Link>
        ) : chat.parentChatId ? (
          <span className="shrink-0 text-xs text-muted-foreground">子聊天</span>
        ) : null}
        <select
          className="h-8 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-50"
          value={chat.agent ?? ""}
          disabled={!canWrite}
          onChange={(event) => void harborApi.setAgent(chat.id, event.target.value).then(() => queryClient.invalidateQueries({ queryKey: ["chats", workspaceId] }))}
        >
          <option value="" disabled>
            选择 agent
          </option>
          {agents.data?.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name}
            </option>
          ))}
        </select>
        <select
          className="h-8 max-w-64 rounded-md border border-border bg-background px-2 text-sm disabled:opacity-50"
          value={chat.modelProvider && chat.modelId ? `${chat.modelProvider}/${chat.modelId}` : ""}
          disabled={!canWrite}
          onChange={(event) => {
            const [providerID, id] = event.target.value.split("/");
            if (providerID && id) void harborApi.setModel(chat.id, { providerID, id });
          }}
        >
          <option value="" disabled>
            选择模型
          </option>
          {models.data?.map((model) => (
            <option key={`${model.providerID}/${model.id}`} value={`${model.providerID}/${model.id}`}>
              {model.name}
            </option>
          ))}
        </select>
        <span className="ml-auto text-xs text-muted-foreground">{statusLabel(chat)}</span>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-6">
          {messages.data?.data.map((message) => (
            <MessageView
              key={message.id}
              message={message}
              actors={messages.data?.actors}
              live={texts[message.id]?.chatId === chat.id ? texts[message.id] : undefined}
              reasoningOpen={reasoningOpen}
            />
          ))}
          {Object.entries(texts)
            .filter(([id, value]) => value.chatId === chat.id && !messages.data?.data.some((message) => message.id === id))
            .map(([id, value]) => (
              <AssistantBubble key={id} text={value.text} reasoning={value.reasoning} reasoningOpen={reasoningOpen} />
            ))}
          {visiblePending.map((item) => (
            <div key={item.clientId} className="ml-auto flex max-w-[80%] flex-col items-end gap-1">
              {sender ? <div className="text-xs text-muted-foreground">{sender}</div> : null}
              <div className="rounded-2xl bg-primary px-3 py-2 text-sm text-primary-foreground">
                {item.text}
                {item.failed ? <div className="mt-1 text-xs">发送失败</div> : null}
              </div>
            </div>
          ))}
          <div ref={bottom} />
        </div>
      </ScrollArea>
      <form
        className="border-t border-border p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void send(running ? "steer" : undefined);
        }}
      >
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void send(running ? "queue" : undefined);
            } else if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send(running ? "steer" : undefined);
            }
          }}
          placeholder={canWrite ? (running ? "Enter 插话，Ctrl/⌘ Enter 排到这轮之后" : "输入消息，Enter 发送") : "只读"}
          disabled={!canWrite}
          rows={3}
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm outline-none"
        />
        <div className="mt-2 flex justify-end gap-2">
          {running && canWrite ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => void harborApi.interrupt(chat.id).then(() => queryClient.invalidateQueries({ queryKey: ["chats", workspaceId] }))}
            >
              停止
            </Button>
          ) : null}
          <Button type="submit" disabled={!canWrite || !text.trim()}>
            发送
          </Button>
        </div>
      </form>
    </div>
  );
}

function MessageView({
  message,
  live,
  actors,
  reasoningOpen,
}: {
  message: TranscriptMessage;
  live?: LiveText;
  actors?: Record<string, { id: string; name: string }>;
  reasoningOpen: boolean;
}) {
  if (message.type === "user") {
    const name = message.metadata?.actorId ? actors?.[message.metadata.actorId]?.name : undefined;
    return (
      <div className="ml-auto flex max-w-[80%] flex-col items-end gap-1">
        {name ? <div className="text-xs text-muted-foreground">{name}</div> : null}
        <div className="rounded-2xl bg-primary px-3 py-2 text-sm text-primary-foreground">{message.text}</div>
      </div>
    );
  }
  if (message.type === "assistant") {
    const storedText = message.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("") ?? "";
    const storedReasoning = message.content?.filter((part) => part.type === "reasoning").map((part) => part.text ?? "").join("") ?? "";
    const text = mergeLiveText(storedText, live?.text);
    const reasoning = mergeLiveText(storedReasoning, live?.reasoning);
    const tools = message.content?.filter((part) => part.type === "tool") ?? [];
    return (
      <div className="max-w-[85%] space-y-2">
        <AssistantBubble text={text} reasoning={reasoning} reasoningOpen={reasoningOpen} />
        {tools.map((tool) => (
          <div key={tool.id} className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground">
            {tool.name} · {tool.state?.status}
          </div>
        ))}
      </div>
    );
  }
  if (message.type === "agent-switched") return <p className="text-center text-xs text-muted-foreground">切换到 {message.agent}</p>;
  if (message.type === "model-switched") return <p className="text-center text-xs text-muted-foreground">模型 {message.model?.providerID}/{message.model?.id}</p>;
  if (message.type === "compaction") return <p className="text-center text-xs text-muted-foreground">上下文已压缩</p>;
  if (message.type === "shell") return <p className="text-xs text-muted-foreground">shell</p>;
  return null;
}

function AssistantBubble({ text, reasoning, reasoningOpen }: { text: string; reasoning: string; reasoningOpen: boolean }) {
  if (!text && !reasoning) return null;
  return (
    <div className="rounded-2xl bg-muted px-3 py-2 text-sm leading-6">
      {reasoning ? <ReasoningBlock text={reasoning} startOpen={reasoningOpen} /> : null}
      <p className="whitespace-pre-wrap">{text}</p>
    </div>
  );
}

function ReasoningBlock({ text, startOpen }: { text: string; startOpen: boolean }) {
  const details = useRef<HTMLDetailsElement>(null);
  const applied = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    if (!details.current || applied.current === startOpen) return;
    applied.current = startOpen;
    details.current.open = startOpen;
  }, [startOpen]);
  return (
    <details ref={details} className="mb-2 text-xs text-muted-foreground">
      <summary>思考</summary>
      <p className="mt-1 whitespace-pre-wrap">{text}</p>
    </details>
  );
}

function SettingsPage({ workspaceId, role }: { workspaceId: string; role: string }) {
  const queryClient = useQueryClient();
  const userSettings = useQuery({ queryKey: ["settings", "user"], queryFn: harborApi.userSettings });
  const workspaceSettings = useQuery({
    queryKey: ["settings", "workspace", workspaceId],
    queryFn: () => harborApi.workspaceSettings(workspaceId),
  });
  const canEditWorkspace = role === "owner";
  const userLoaded = Boolean(userSettings.data);
  const workspaceLoaded = Boolean(workspaceSettings.data);
  const reasoningOpen = userSettings.data?.settings["transcript.reasoning"].open ?? false;
  const savedNote = workspaceSettings.data?.settings["header.note"].text ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const note = draft ?? savedNote;

  async function saveReasoning(open: boolean) {
    setError(null);
    const previous = userSettings.data;
    if (previous) {
      queryClient.setQueryData(["settings", "user"], {
        ...previous,
        settings: { ...previous.settings, "transcript.reasoning": { open } },
      });
    }
    try {
      const next = await harborApi.setReasoningOpen(open);
      queryClient.setQueryData(["settings", "user"], next);
    } catch {
      if (previous) queryClient.setQueryData(["settings", "user"], previous);
      setError("没有保存成功");
    }
  }

  async function saveNote(event: FormEvent) {
    event.preventDefault();
    if (!canEditWorkspace) return;
    setPending(true);
    setError(null);
    try {
      const next = await harborApi.setWorkspaceNote(workspaceId, note);
      queryClient.setQueryData(["settings", "workspace", workspaceId], next);
      setDraft(null);
    } catch {
      setError("没有保存成功");
    } finally {
      setPending(false);
    }
  }

  return (
    <ScrollArea className="h-full">
      <div className="mx-auto flex max-w-xl flex-col gap-8 px-6 py-8">
        <h1 className="text-lg font-semibold">设置</h1>
        <section className="space-y-3">
          <h2 className="text-sm font-medium">个人</h2>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              name="reasoning-open"
              disabled={!userLoaded}
              checked={reasoningOpen}
              onChange={(event) => void saveReasoning(event.target.checked)}
            />
            思考过程默认展开
          </label>
          <p className="text-xs text-muted-foreground">只影响你自己的转录。别人读不到这项。</p>
        </section>
        <section className="space-y-3">
          <h2 className="text-sm font-medium">工作区</h2>
          <form className="space-y-3" onSubmit={(event) => void saveNote(event)}>
            <label className="block space-y-2 text-sm">
              <span>名称旁边的说明</span>
              <input
                type="text"
                name="workspace-note"
                maxLength={80}
                autoComplete="off"
                disabled={!canEditWorkspace || !workspaceLoaded}
                value={note}
                onChange={(event) => setDraft(event.target.value)}
                className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm disabled:opacity-60"
              />
            </label>
            <p className="text-xs text-muted-foreground">
              {canEditWorkspace ? "成员都能看见这一行。只有所有者可以修改。" : "只有所有者可以修改。"}
            </p>
            {canEditWorkspace ? (
              <Button type="submit" disabled={pending || !workspaceLoaded || note === savedNote}>
                保存
              </Button>
            ) : null}
          </form>
        </section>
        <section className="space-y-2">
          <h2 className="text-sm font-medium">模型</h2>
          <p className="text-sm text-muted-foreground">模型供应商的密钥在 OpenCode 里配置，不会写入 Harbor。</p>
        </section>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </div>
    </ScrollArea>
  );
}

function RoundAside({ chat, tools, canWrite }: { chat: Chat | null; tools: RoundTool[]; canWrite: boolean }) {
  const detail = useQuery({
    queryKey: ["chat", chat?.id],
    queryFn: () => harborApi.chat(chat!.id),
    enabled: Boolean(chat),
  });
  const messages = useQuery({
    queryKey: ["messages", chat?.id],
    queryFn: () => harborApi.messages(chat!.id),
    enabled: Boolean(chat),
  });
  const shown = toolsInRound(chat ? messages.data?.data : undefined, chat ? tools : []);
  const ask = chat?.runState === "needs_you" && detail.data?.runState === "needs_you" ? detail.data.ask ?? null : null;
  const readingAsk = chat?.runState === "needs_you" && !ask && !detail.isError;
  return (
    <aside className="min-h-0 overflow-auto border-l border-border p-4">
      <h2 className="text-sm font-medium">这一轮</h2>
      <p className="mt-2 text-sm text-muted-foreground">{chat ? statusLabel(chat) : "没有进行中的聊天"}</p>
      {chat?.outcome ? <p className="mt-1 text-xs text-muted-foreground">结果 {chat.outcome}</p> : null}
      {chat && ask ? <Decision key={ask.id} chatId={chat.id} ask={ask} canWrite={canWrite} /> : null}
      {readingAsk ? <p className="mt-3 text-xs text-muted-foreground">正在读取要确认的内容</p> : null}
      {chat?.runState === "needs_you" && !ask && detail.isError ? <p className="mt-3 text-xs text-muted-foreground">暂时读不到要确认的内容</p> : null}
      <Separator className="my-4" />
      <ul className="space-y-2 text-sm">
        {shown.length === 0 ? <li className="text-muted-foreground">还没有工具调用</li> : null}
        {shown.map((tool) => (
          <li key={tool.id} className="rounded-md bg-muted px-2 py-1.5">
            <div className="truncate">{tool.name || tool.id}</div>
            <div className="text-xs text-muted-foreground">{tool.status}</div>
          </li>
        ))}
      </ul>
    </aside>
  );
}

function TaskRail({
  workspaceId,
  chatId,
  chats,
  canWrite,
}: {
  workspaceId: string;
  chatId?: string;
  chats: Chat[] | undefined;
  canWrite: boolean;
}) {
  const queryClient = useQueryClient();
  const tasks = useQuery({
    queryKey: ["tasks", workspaceId],
    queryFn: () => harborApi.tasks(workspaceId),
    refetchInterval: 3000,
  });
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => harborApi.createTask(workspaceId, chatId!),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["tasks", workspaceId] });
    },
    onError: () => setError("没有记下"),
  });
  const mark = useMutation({
    mutationFn: (input: { id: string; mark: "completed" | "cancelled" | "open" }) => harborApi.markTask(input.id, input.mark),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["tasks", workspaceId] });
    },
    onError: () => setError("没有记下"),
  });
  const current = tasks.data?.find((task) => task.chatId === chatId);
  const ordered = tasks.data ?? [];
  return (
    <section className="flex h-full min-h-0 flex-col border-t border-border">
      <div className="px-3 pt-2 text-xs font-medium text-muted-foreground">任务</div>
      {canWrite && chatId ? (
        <div className="px-3 py-2">
          {current?.mark ? (
            <Button type="button" size="sm" variant="secondary" className="w-full" disabled={mark.isPending} onClick={() => mark.mutate({ id: current.id, mark: "open" })}>
              重新打开
            </Button>
          ) : (
            <Button type="button" size="sm" variant="secondary" className="w-full" disabled={create.isPending || Boolean(current)} onClick={() => create.mutate()}>
              {current ? "已在跟踪" : "跟踪当前聊天"}
            </Button>
          )}
        </div>
      ) : (
        <div className="h-2" />
      )}
      <ScrollArea className="min-h-0 flex-1">
        <ul className="flex flex-col gap-1 px-2 pb-3">
          {ordered.length === 0 ? <li className="px-2 text-xs text-muted-foreground">{chatId ? "还没有任务" : "打开一条聊天后可以跟踪"}</li> : null}
          {ordered.map((task) => {
            const live = chats?.find((item) => item.id === task.chatId);
            const progress = live ?? task.chat;
            const markLabel = task.mark === "completed" ? " · 已完成" : task.mark === "cancelled" ? " · 已取消" : "";
            return (
              <li key={task.id} className={`rounded-md ${task.chatId === chatId ? "bg-accent" : ""}`}>
                <Link to="/w/$workspaceId/c/$chatId" params={{ workspaceId, chatId: task.chatId }} className="block rounded-md px-2 py-2 text-sm hover:bg-accent">
                  <div className="truncate">{progress.title || "新聊天"}</div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {statusLabel(progress)}
                    {markLabel}
                  </div>
                </Link>
                {canWrite ? (
                  <div className="flex gap-1 px-2 pb-2">
                    {task.mark ? (
                      <Button type="button" size="sm" variant="ghost" disabled={mark.isPending} onClick={() => mark.mutate({ id: task.id, mark: "open" })}>
                        重新打开
                      </Button>
                    ) : (
                      <>
                        <Button type="button" size="sm" variant="ghost" disabled={mark.isPending} onClick={() => mark.mutate({ id: task.id, mark: "completed" })}>
                          完成
                        </Button>
                        <Button type="button" size="sm" variant="ghost" disabled={mark.isPending} onClick={() => mark.mutate({ id: task.id, mark: "cancelled" })}>
                          取消
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </ScrollArea>
      {error ? <p className="px-3 pb-2 text-xs text-destructive">{error}</p> : null}
    </section>
  );
}

function Decision({ chatId, ask, canWrite }: { chatId: string; ask: PendingAsk; canWrite: boolean }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function submit(body: Parameters<typeof harborApi.decide>[1]) {
    setError(null);
    setPending(true);
    try {
      await harborApi.decide(chatId, body);
      await queryClient.invalidateQueries({ queryKey: ["chats"] });
      await queryClient.invalidateQueries({ queryKey: ["chat", chatId] });
    } catch {
      setError("没有提交成功");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="mt-4 space-y-3 text-sm">
      {ask.kind === "permission" ? (
        <>
          <p className="break-words">{ask.action}</p>
          {ask.resources.length > 0 ? <p className="break-words text-xs text-muted-foreground">{ask.resources.join("，")}</p> : null}
          {ask.message ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{ask.message}</p> : null}
          {canWrite ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={pending} onClick={() => void submit({ kind: "permission", id: ask.id, decision: "once" })}>
                仅此一次
              </Button>
              <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={() => void submit({ kind: "permission", id: ask.id, decision: "always" })}>
                始终允许
              </Button>
              <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={() => void submit({ kind: "permission", id: ask.id, decision: "reject" })}>
                拒绝
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <QuestionAsk ask={ask} canWrite={canWrite} pending={pending} onSubmit={(answer) => void submit({ kind: "question", id: ask.id, answer })} onDismiss={() => void submit({ kind: "question", id: ask.id, dismiss: true })} />
      )}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function QuestionAsk({
  ask,
  canWrite,
  pending,
  onSubmit,
  onDismiss,
}: {
  ask: Extract<PendingAsk, { kind: "question" }>;
  canWrite: boolean;
  pending: boolean;
  onSubmit: (answer: Record<string, string | number | boolean | string[]>) => void;
  onDismiss: () => void;
}) {
  const [selected, setSelected] = useState<Record<string, string | string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const visible = ask.fields.filter((field) => fieldActive(field, selected, custom));
  const answer = collectAnswer(visible, selected, custom);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (Object.keys(answer).length === 0) return;
        onSubmit(answer);
      }}
    >
      <p className="font-medium">{ask.title}</p>
      {visible.map((field) => (
        <fieldset key={field.key} className="space-y-1">
          <legend className="text-xs text-muted-foreground">{field.title || field.key}</legend>
          {field.description ? <p className="whitespace-pre-wrap break-words">{field.description}</p> : null}
          {field.type === "external" && field.url ? (
            <a className="break-all text-xs underline" href={field.url} target="_blank" rel="noreferrer">
              {field.url}
            </a>
          ) : null}
          {field.type === "boolean" ? (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={selected[field.key] === "true"}
                disabled={!canWrite}
                onChange={(event) => setSelected((current) => ({ ...current, [field.key]: event.target.checked ? "true" : "false" }))}
              />
              是
            </label>
          ) : null}
          {field.type === "multiselect"
            ? field.options.map((option) => {
                const values = Array.isArray(selected[field.key]) ? selected[field.key] : [];
                return (
                  <label key={option.value} className="flex items-start gap-2 text-xs">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={values.includes(option.value)}
                      disabled={!canWrite}
                      onChange={() =>
                        setSelected((current) => {
                          const value = current[field.key];
                          const picked = Array.isArray(value) ? value : [];
                          const next = picked.includes(option.value) ? picked.filter((item) => item !== option.value) : [...picked, option.value];
                          return { ...current, [field.key]: next };
                        })
                      }
                    />
                    <span>
                      {option.label}
                      {option.description ? <span className="block text-muted-foreground">{option.description}</span> : null}
                    </span>
                  </label>
                );
              })
            : null}
          {field.type === "string"
            ? field.options.map((option) => (
                <label key={option.value} className="flex items-start gap-2 text-xs">
                  <input
                    type="radio"
                    name={`${ask.id}-${field.key}`}
                    checked={selected[field.key] === option.value && !custom[field.key]?.trim()}
                    disabled={!canWrite}
                    onChange={() => {
                      setSelected((current) => ({ ...current, [field.key]: option.value }));
                      setCustom((current) => ({ ...current, [field.key]: "" }));
                    }}
                  />
                  <span>
                    {option.label}
                    {option.description ? <span className="block text-muted-foreground">{option.description}</span> : null}
                  </span>
                </label>
              ))
            : null}
          {field.type === "number" || field.type === "integer" || (field.custom && field.type !== "external" && field.type !== "boolean") ? (
            <input
              className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
              placeholder={field.custom ? "自己填写" : field.title || field.key}
              inputMode={field.type === "number" || field.type === "integer" ? "decimal" : "text"}
              disabled={!canWrite}
              value={custom[field.key] ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                setCustom((current) => ({ ...current, [field.key]: value }));
                if (field.type === "string" && value.trim()) setSelected((current) => ({ ...current, [field.key]: "" }));
              }}
            />
          ) : null}
        </fieldset>
      ))}
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={pending || Object.keys(answer).length === 0}>
            提交回答
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={onDismiss}>
            不回答
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function fieldActive(field: AskField, selected: Record<string, string | string[]>, custom: Record<string, string>) {
  return field.when.every((item) => {
    const typed = custom[item.key]?.trim();
    const current = typed || selected[item.key];
    const values = Array.isArray(current) ? current : current ? [String(current)] : [];
    const hit = values.includes(String(item.value));
    return item.op === "eq" ? hit : !hit;
  });
}

function collectAnswer(fields: AskField[], selected: Record<string, string | string[]>, custom: Record<string, string>) {
  const answer: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    if (field.type === "external") continue;
    if (field.type === "boolean") {
      if (selected[field.key] === "true" || selected[field.key] === "false") answer[field.key] = selected[field.key] === "true";
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const raw = custom[field.key]?.trim();
      if (!raw) continue;
      const value = field.type === "integer" ? Number.parseInt(raw, 10) : Number(raw);
      if (!Number.isNaN(value)) answer[field.key] = value;
      continue;
    }
    if (field.type === "multiselect") {
      const values = Array.isArray(selected[field.key]) ? [...selected[field.key]] : [];
      const extra = custom[field.key]?.trim();
      if (extra) values.push(extra);
      if (values.length > 0) answer[field.key] = values;
      continue;
    }
    const typed = custom[field.key]?.trim();
    if (typed) answer[field.key] = typed;
    else if (typeof selected[field.key] === "string" && selected[field.key]) answer[field.key] = selected[field.key];
  }
  return answer;
}

const roleLabel: Record<MemberRole, string> = {
  owner: "所有者",
  editor: "可编辑",
  viewer: "只读",
};

function MembersButton({ workspaceId, role, selfId }: { workspaceId: string; role: MemberRole; selfId?: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const members = useQuery({ queryKey: ["members", workspaceId], queryFn: () => harborApi.members(workspaceId), enabled: open });
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<MemberRole>("editor");
  const [error, setError] = useState<string | null>(null);
  const invite = useMutation({
    mutationFn: () => harborApi.invite(workspaceId, email.trim(), inviteRole),
    onSuccess: async () => {
      setEmail("");
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["members", workspaceId] });
    },
    onError: (reason: Error) => setError(memberError(reason)),
  });
  const change = useMutation({
    mutationFn: (input: { userId: string; role: MemberRole }) => harborApi.setRole(workspaceId, input.userId, input.role),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["members", workspaceId] });
    },
    onError: async (reason: Error) => {
      setError(memberError(reason));
      await queryClient.invalidateQueries({ queryKey: ["members", workspaceId] });
    },
  });
  const remove = useMutation({
    mutationFn: (userId: string) => harborApi.removeMember(workspaceId, userId),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["members", workspaceId] });
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    },
    onError: (reason: Error) => setError(memberError(reason)),
  });
  return (
    <div className="relative">
      <Button type="button" variant="ghost" size="sm" onClick={() => setOpen((value) => !value)}>
        成员
      </Button>
      {open ? (
        <div className="absolute right-0 top-9 z-20 w-80 rounded-md border border-border bg-background p-3 shadow-lg">
          <div className="mb-2 text-sm font-medium">成员</div>
          <ul className="max-h-64 space-y-2 overflow-auto">
            {members.data?.map((member) => (
              <li key={member.userId} className="flex items-center gap-2 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="truncate">{member.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{member.email}</div>
                </div>
                {role === "owner" && member.userId !== selfId ? (
                  <select
                    className="h-8 rounded-md border border-border bg-background px-1 text-xs"
                    value={member.role}
                    onChange={(event) => change.mutate({ userId: member.userId, role: event.target.value as MemberRole })}
                  >
                    <option value="owner">所有者</option>
                    <option value="editor">可编辑</option>
                    <option value="viewer">只读</option>
                  </select>
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground">{roleLabel[member.role]}</span>
                )}
                {role === "owner" && member.userId !== selfId ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => remove.mutate(member.userId)}>
                    移出
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {role === "owner" ? (
            <form
              className="mt-3 space-y-2 border-t border-border pt-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!email.trim()) return;
                invite.mutate();
              }}
            >
              <input
                className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm"
                placeholder="邮箱"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
              <div className="flex gap-2">
                <select
                  className="h-8 flex-1 rounded-md border border-border bg-background px-2 text-sm"
                  value={inviteRole}
                  onChange={(event) => setInviteRole(event.target.value as MemberRole)}
                >
                  <option value="editor">可编辑</option>
                  <option value="viewer">只读</option>
                  <option value="owner">所有者</option>
                </select>
                <Button type="submit" size="sm" disabled={invite.isPending || !email.trim()}>
                  邀请
                </Button>
              </div>
            </form>
          ) : (
            <p className="mt-3 text-xs text-muted-foreground">只有所有者能邀请和改角色。</p>
          )}
          {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function memberError(error: Error) {
  if (error.message === "already_member") return "已经是成员";
  if (error.message === "last_owner") return "至少留一个所有者";
  if (error.message === "forbidden") return "没有权限";
  if (error.message === "invalid_request") return "请检查邮箱";
  return "没有记下";
}

export function LoginScreen() {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const login = useMutation({
    mutationFn: () => harborApi.login(email.trim(), name.trim() || undefined),
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ["me"] });
    },
    onError: () => setError("没有登录"),
  });
  return (
    <main className="grid h-full place-items-center">
      <form
        className="w-full max-w-md space-y-3 rounded-lg border border-border p-6"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          login.mutate();
        }}
      >
        <h1 className="text-lg font-semibold">登录 Harbor</h1>
        <p className="text-sm text-muted-foreground">用邮箱认出你是谁。第一次使用这个邮箱会建一个用户。Harbor 不保存密码。</p>
        <input
          className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
          type="email"
          placeholder="邮箱"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <input
          className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
          placeholder="名字，第一次使用时填写"
          autoComplete="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={login.isPending || !email.trim()}>
          登录
        </Button>
      </form>
    </main>
  );
}

function CreateWorkspace() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("本地工作区");
  const [rootPath, setRootPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => harborApi.createWorkspace(name, rootPath),
    onSuccess: async (workspace) => {
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      void navigate({ to: "/w/$workspaceId", params: { workspaceId: workspace.id } });
    },
    onError: (reason: Error) => setError(reason.message),
  });
  return (
    <main className="grid h-full place-items-center">
      <form
        className="w-full max-w-md space-y-3 rounded-lg border border-border p-6"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          create.mutate();
        }}
      >
        <h1 className="text-lg font-semibold">新建工作区</h1>
        <p className="text-sm text-muted-foreground">填写这台机器上的绝对路径。Harbor 会把它交给 OpenCode 当作 location。</p>
        <input className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm" value={name} onChange={(event) => setName(event.target.value)} />
        <input
          className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm"
          placeholder="/absolute/path"
          value={rootPath}
          onChange={(event) => setRootPath(event.target.value)}
        />
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={create.isPending || !rootPath}>
          创建
        </Button>
      </form>
    </main>
  );
}
