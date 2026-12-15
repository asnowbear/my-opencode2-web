import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { harborApi, type Chat, type RunState, type TranscriptMessage } from "@/lib/api";
import { applyTextFrame, mergeLiveText, type LiveText } from "@/lib/live";

type LiveTool = { id: string; name?: string; status: string };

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

export function WorkspaceScreen() {
  const params = useParams({ strict: false }) as { workspaceId?: string; chatId?: string };
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const workspaces = useQuery({ queryKey: ["workspaces"], queryFn: harborApi.workspaces });
  const health = useQuery({ queryKey: ["health"], queryFn: harborApi.health, refetchInterval: 5000 });
  const workspaceId = params.workspaceId ?? workspaces.data?.[0]?.id;
  const chats = useQuery({
    queryKey: ["chats", workspaceId],
    queryFn: () => harborApi.chats(workspaceId!),
    enabled: Boolean(workspaceId),
    refetchInterval: 3000,
  });
  const restored = useRef<ReturnType<typeof loadLive> | null>(null);
  if (restored.current === null) restored.current = loadLive();
  const lastSeq = useRef(restored.current.seq);
  const [texts, setTexts] = useState<Record<string, LiveText>>(restored.current.texts);
  const textsRef = useRef(texts);
  const [tools, setTools] = useState<LiveTool[]>([]);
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
              chat.id === frame.chatId ? { ...chat, runState: frame.payload.runState ?? chat.runState, outcome: frame.payload.outcome ?? chat.outcome } : chat,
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
          setTools((current) => {
            const next = current.filter((tool) => tool.id !== frame.payload.id);
            next.push({ id: frame.payload.id!, name: frame.payload.name, status: frame.payload.status ?? "streaming" });
            return next.slice(-8);
          });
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

  const active = chats.data?.find((chat) => chat.id === params.chatId) ?? null;

  return (
    <div className="grid h-full grid-cols-[260px_minmax(0,1fr)_280px] grid-rows-[48px_minmax(0,1fr)]">
      <header className="col-span-3 flex items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold tracking-wide">Harbor</span>
          <span className="text-xs text-muted-foreground">{workspaces.data.find((item) => item.id === workspaceId)?.name}</span>
        </div>
        <span className="text-xs text-muted-foreground">
          {health.data?.opencode.healthy ? `OpenCode ${health.data.opencode.version}` : "OpenCode 未就绪"}
        </span>
      </header>
      <aside className="border-r border-border">
        <div className="p-3">
          <Button className="w-full" onClick={() => createChat.mutate()} disabled={createChat.isPending || !health.data?.opencode.healthy}>
            新建聊天
          </Button>
        </div>
        <ScrollArea className="h-[calc(100%-60px)]">
          <ul className="flex flex-col gap-1 px-2 pb-4">
            {chats.data?.map((chat) => (
              <li key={chat.id}>
                <Link
                  to="/w/$workspaceId/c/$chatId"
                  params={{ workspaceId, chatId: chat.id }}
                  className={`block rounded-md px-2 py-2 text-sm hover:bg-accent ${chat.id === params.chatId ? "bg-accent" : ""}`}
                >
                  <div className="truncate">{chat.title || "新聊天"}</div>
                  <div className="mt-1 text-xs text-muted-foreground">{runLabel[chat.runState]}</div>
                </Link>
              </li>
            ))}
          </ul>
        </ScrollArea>
      </aside>
      <section className="min-w-0">
        {active ? (
          <Conversation key={active.id} chat={active} workspaceId={workspaceId} texts={texts} />
        ) : (
          <div className="grid h-full place-items-center text-sm text-muted-foreground">选择一条聊天，或新建一条。</div>
        )}
      </section>
      <aside className="border-l border-border p-4">
        <h2 className="text-sm font-medium">这一轮</h2>
        <p className="mt-2 text-sm text-muted-foreground">{active ? runLabel[active.runState] : "没有进行中的聊天"}</p>
        {active?.outcome ? <p className="mt-1 text-xs text-muted-foreground">结果 {active.outcome}</p> : null}
        <Separator className="my-4" />
        <ul className="space-y-2 text-sm">
          {tools.length === 0 ? <li className="text-muted-foreground">还没有工具调用</li> : null}
          {tools.map((tool) => (
            <li key={tool.id} className="rounded-md bg-muted px-2 py-1.5">
              <div className="truncate">{tool.name || tool.id}</div>
              <div className="text-xs text-muted-foreground">{tool.status}</div>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

function Conversation({ chat, workspaceId, texts }: { chat: Chat; workspaceId: string; texts: Record<string, LiveText> }) {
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
        <select
          className="h-8 rounded-md border border-border bg-background px-2 text-sm"
          value={chat.agent ?? ""}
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
          className="h-8 max-w-64 rounded-md border border-border bg-background px-2 text-sm"
          value={chat.modelProvider && chat.modelId ? `${chat.modelProvider}/${chat.modelId}` : ""}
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
        <span className="ml-auto text-xs text-muted-foreground">{runLabel[chat.runState]}</span>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-6">
          {messages.data?.data.map((message) => (
            <MessageView key={message.id} message={message} live={texts[message.id]?.chatId === chat.id ? texts[message.id] : undefined} />
          ))}
          {Object.entries(texts)
            .filter(([id, value]) => value.chatId === chat.id && !messages.data?.data.some((message) => message.id === id))
            .map(([id, value]) => (
              <AssistantBubble key={id} text={value.text} reasoning={value.reasoning} />
            ))}
          {visiblePending.map((item) => (
            <div key={item.clientId} className="ml-auto max-w-[80%] rounded-2xl bg-primary px-3 py-2 text-sm text-primary-foreground">
              {item.text}
              {item.failed ? <div className="mt-1 text-xs">发送失败</div> : null}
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
          placeholder={running ? "Enter 插话，Ctrl/⌘ Enter 排到这轮之后" : "输入消息，Enter 发送"}
          rows={3}
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm outline-none"
        />
        <div className="mt-2 flex justify-end gap-2">
          {running ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => void harborApi.interrupt(chat.id).then(() => queryClient.invalidateQueries({ queryKey: ["chats", workspaceId] }))}
            >
              停止
            </Button>
          ) : null}
          <Button type="submit" disabled={!text.trim()}>
            发送
          </Button>
        </div>
      </form>
    </div>
  );
}

function MessageView({ message, live }: { message: TranscriptMessage; live?: LiveText }) {
  if (message.type === "user") {
    return <div className="ml-auto max-w-[80%] rounded-2xl bg-primary px-3 py-2 text-sm text-primary-foreground">{message.text}</div>;
  }
  if (message.type === "assistant") {
    const storedText = message.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("") ?? "";
    const storedReasoning = message.content?.filter((part) => part.type === "reasoning").map((part) => part.text ?? "").join("") ?? "";
    const text = mergeLiveText(storedText, live?.text);
    const reasoning = mergeLiveText(storedReasoning, live?.reasoning);
    const tools = message.content?.filter((part) => part.type === "tool") ?? [];
    return (
      <div className="max-w-[85%] space-y-2">
        <AssistantBubble text={text} reasoning={reasoning} />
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

function AssistantBubble({ text, reasoning }: { text: string; reasoning: string }) {
  if (!text && !reasoning) return null;
  return (
    <div className="rounded-2xl bg-muted px-3 py-2 text-sm leading-6">
      {reasoning ? <details className="mb-2 text-xs text-muted-foreground"><summary>思考</summary><p className="mt-1 whitespace-pre-wrap">{reasoning}</p></details> : null}
      <p className="whitespace-pre-wrap">{text}</p>
    </div>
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
