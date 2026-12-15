import { applyTextFrame, mergeLiveText } from "./live.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

export function runLiveTextTests() {
  assert(mergeLiveText("Hello", undefined) === "Hello", "missing live text keeps the transcript");
  assert(mergeLiveText("", "Hi") === "Hi", "an empty transcript shows the live text");
  assert(mergeLiveText("Hello", "Hello world") === "Hello world", "a fuller live copy replaces a prefix");
  assert(mergeLiveText("Hello world", " world") === "Hello world", "a suffix already stored is not repeated");
  assert(mergeLiveText("Hello", " world") === "Hello world", "tokens after the snapshot are appended");

  const started = applyTextFrame({}, { chatId: "c", type: "text.delta", payload: { assistantMessageID: "m", delta: "Hel" } });
  const more = applyTextFrame(started, { chatId: "c", type: "text.delta", payload: { assistantMessageID: "m", delta: "lo" } });
  const ended = applyTextFrame(more, { chatId: "c", type: "text.ended", payload: { assistantMessageID: "m", text: "Hello" } });
  assert(ended.m?.text === "Hello" && ended.m.chatId === "c", "text.ended replaces the accumulated delta");
  const reasoning = applyTextFrame(ended, { chatId: "c", type: "reasoning.delta", payload: { assistantMessageID: "m", delta: "think" } });
  assert(reasoning.m?.text === "Hello" && reasoning.m.reasoning === "think", "reasoning accumulates beside the text");
  console.log("live text ok");
}
