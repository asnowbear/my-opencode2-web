export type RoundTool = { id: string; name?: string; status: string };

type ToolPart = { type?: string; id?: unknown; name?: unknown; state?: { status?: unknown } };
type ToolCarrier = { type?: string; content?: ToolPart[] };

const LIVE_LIMIT = 8;

export function applyLiveTool(current: RoundTool[], incoming: RoundTool) {
  const previous = current.find((tool) => tool.id === incoming.id);
  const next = current.filter((tool) => tool.id !== incoming.id);
  next.push(pick(incoming.id, incoming.name || previous?.name, incoming.status || previous?.status || "streaming"));
  return next.slice(-LIVE_LIMIT);
}

export function toolsInRound(messages: ToolCarrier[] | undefined, live: RoundTool[]) {
  const split = messages ? splitRound(messages) : { current: [] as RoundTool[], prior: new Set<string>() };
  const currentIds = new Set(split.current.map((tool) => tool.id));
  const liveById = new Map<string, RoundTool>();
  for (const tool of live) {
    if (!tool.id || (split.prior.has(tool.id) && !currentIds.has(tool.id))) continue;
    const previous = liveById.get(tool.id);
    liveById.set(tool.id, pick(tool.id, tool.name || previous?.name, tool.status || previous?.status || ""));
  }
  const seen = new Set<string>();
  const ordered: RoundTool[] = [];
  for (const tool of split.current) {
    if (seen.has(tool.id)) continue;
    seen.add(tool.id);
    const fresh = liveById.get(tool.id);
    ordered.push(fresh ? pick(tool.id, fresh.name || tool.name, fresh.status || tool.status) : tool);
  }
  for (const tool of liveById.values()) {
    if (seen.has(tool.id)) continue;
    seen.add(tool.id);
    ordered.push(tool);
  }
  return ordered;
}

function splitRound(messages: ToolCarrier[]) {
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.type === "user") {
      start = index + 1;
      break;
    }
  }
  const prior = new Set<string>();
  const order: string[] = [];
  const current = new Map<string, RoundTool>();
  messages.forEach((message, index) => {
    for (const tool of readTools(message)) {
      if (index < start) {
        prior.add(tool.id);
        continue;
      }
      if (!current.has(tool.id)) order.push(tool.id);
      current.set(tool.id, tool);
    }
  });
  return { current: order.map((id) => current.get(id)!), prior };
}

function readTools(message: ToolCarrier) {
  if (message.type !== "assistant") return [];
  const tools: RoundTool[] = [];
  for (const part of message.content ?? []) {
    if (part?.type !== "tool" || typeof part.id !== "string" || !part.id) continue;
    const name = typeof part.name === "string" && part.name ? part.name : undefined;
    const status = typeof part.state?.status === "string" ? part.state.status : "";
    tools.push(pick(part.id, name, status));
  }
  return tools;
}

function pick(id: string, name: string | undefined, status: string): RoundTool {
  return name ? { id, name, status } : { id, status };
}
