export type LiveText = {
  text: string;
  reasoning: string;
  chatId: string;
};

export function mergeLiveText(stored: string, live: string | undefined) {
  if (!live) return stored;
  if (!stored || live.startsWith(stored)) return live;
  if (stored.startsWith(live) || stored.endsWith(live)) return stored;
  return stored + live;
}

type TextFrame = {
  chatId: string;
  type: "text.delta" | "text.ended" | "reasoning.delta";
  payload: { assistantMessageID?: string; delta?: string; text?: string };
};

export function applyTextFrame(texts: Record<string, LiveText>, frame: TextFrame) {
  const id = frame.payload.assistantMessageID;
  if (!id) return texts;
  const prev = texts[id] ?? { text: "", reasoning: "", chatId: frame.chatId };
  if (frame.type === "text.delta") {
    return { ...texts, [id]: { ...prev, chatId: frame.chatId, text: prev.text + (frame.payload.delta ?? "") } };
  }
  if (frame.type === "text.ended") {
    return { ...texts, [id]: { ...prev, chatId: frame.chatId, text: frame.payload.text ?? prev.text } };
  }
  return {
    ...texts,
    [id]: { ...prev, chatId: frame.chatId, reasoning: prev.reasoning + (frame.payload.delta ?? "") },
  };
}
