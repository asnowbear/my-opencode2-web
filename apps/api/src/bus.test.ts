import { pathToFileURL } from "node:url";
import { attachChatSocket, headSeq, publish, resetBus, RETAINED_FRAMES, subscribe } from "./bus.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

const chatA = "11111111-1111-4111-8111-111111111111";
const chatB = "22222222-2222-4222-8222-222222222222";

function fakeSocket() {
  const listeners: Record<string, Array<(raw?: unknown) => void>> = {};
  const socket = {
    bufferedAmount: 0,
    sent: [] as Array<Record<string, unknown>>,
    closed: null as { code?: number; reason?: string } | null,
    send(data: string) {
      socket.sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close(code?: number, reason?: string) {
      socket.closed = { code, reason };
      for (const listener of listeners.close ?? []) listener();
    },
    on(event: "message" | "close", listener: (raw?: unknown) => void) {
      (listeners[event] ??= []).push(listener);
    },
    emit(raw: unknown) {
      for (const listener of listeners.message ?? []) listener(raw);
    },
  };
  return socket;
}

export function runBusTests() {
  resetBus();
  const first = publish({ chatId: chatA, type: "run_state", payload: { runState: "running" } });
  const second = publish({ chatId: chatA, type: "text.delta", payload: { delta: "a" } });
  const other = publish({ chatId: chatB, type: "text.delta", payload: { delta: "b" } });
  assert(first.seq === 1 && second.seq === 2 && other.seq === 3, "seq is monotonic from 1");
  assert(headSeq() === 3, "head tracks the last seq");

  const received: number[] = [];
  const subscription = subscribe(
    (frame) => {
      received.push(frame.seq);
      return 0;
    },
    () => {
      throw new Error("unexpected close");
    },
  );
  const replayed = subscription.setChats([chatA], 1);
  assert(!replayed.gap && replayed.frames.map((frame) => frame.seq).join(",") === "2", "afterSeq replays only the missed chat");
  assert(received.join(",") === "2", "replay is delivered before later frames");
  publish({ chatId: chatA, type: "text.ended", payload: { text: "a" } });
  publish({ chatId: chatB, type: "shell", payload: {} });
  assert(received.join(",") === "2,4", "live frames stay filtered by chat");
  subscription.unsubscribe();

  const fresh = fakeSocket();
  attachChatSocket(fresh);
  fresh.emit(JSON.stringify({ chats: [chatA], afterSeq: 0 }));
  assert(fresh.sent.length === 0, "afterSeq 0 does not replay history");
  publish({ chatId: chatA, type: "tool", payload: { id: "t" } });
  assert(fresh.sent.at(-1)?.seq === 6 && fresh.sent.at(-1)?.type === "tool", "new frames still arrive");
  fresh.close();

  const late = fakeSocket();
  attachChatSocket(late);
  const held = publish({ chatId: chatA, type: "run_state", payload: { runState: "idle" } });
  late.emit(JSON.stringify({ chats: [chatA] }));
  assert(late.sent.some((frame) => frame.seq === held.seq), "frames held before hello are flushed when afterSeq is omitted");
  late.close();

  resetBus();
  publish({ chatId: chatA, type: "run_state", payload: { runState: "running" } });
  publish({ chatId: chatA, type: "text.delta", payload: { delta: "hi" } });
  const resume = fakeSocket();
  attachChatSocket(resume);
  resume.emit(JSON.stringify({ chats: [chatA], afterSeq: 1 }));
  assert(resume.sent.length === 1, "socket replays one missed frame");
  assert(resume.sent[0]?.type === "text.delta" && (resume.sent[0]?.payload as { delta?: string }).delta === "hi", "replay keeps the payload");
  resume.close();

  const gap = fakeSocket();
  attachChatSocket(gap);
  const duringHello = publish({ chatId: chatA, type: "text.delta", payload: { delta: "held" } });
  gap.emit(JSON.stringify({ chats: [chatA], afterSeq: 50 }));
  assert(gap.sent[0]?.type === "gap", "a cursor past the head is a gap");
  assert(gap.sent[0]?.seq === duringHello.seq - 1, "gap cursor sits just before frames flushed with the hello");
  assert((gap.sent[0]?.payload as { afterSeq?: number }).afterSeq === 50, "gap echoes afterSeq");
  assert(gap.sent[1]?.seq === duringHello.seq, "a frame held across hello is delivered after the gap");
  publish({ chatId: chatA, type: "text.delta", payload: { delta: "next" } });
  assert(gap.sent.at(-1)?.type === "text.delta", "frames after the gap still flow");
  gap.close();

  resetBus();
  for (let i = 0; i < RETAINED_FRAMES + 5; i += 1) {
    publish({ chatId: chatA, type: "text.delta", payload: { delta: String(i) } });
  }
  const dropped = fakeSocket();
  attachChatSocket(dropped);
  dropped.emit(JSON.stringify({ chats: [chatA], afterSeq: 1 }));
  assert(dropped.sent[0]?.type === "gap", "frames pushed out of memory cannot be replayed");
  dropped.close();

  const caughtUp = fakeSocket();
  attachChatSocket(caughtUp);
  caughtUp.emit(JSON.stringify({ chats: [chatA], afterSeq: headSeq() }));
  assert(caughtUp.sent.length === 0 && !caughtUp.closed, "the current head is not a gap");
  caughtUp.close();

  resetBus();
  const slow = fakeSocket();
  slow.bufferedAmount = 1;
  attachChatSocket(slow);
  slow.emit(JSON.stringify({ chats: [chatA], afterSeq: 0 }));
  for (let i = 0; i < 201; i += 1) publish({ chatId: chatA, type: "text.delta", payload: { delta: "x" } });
  assert(slow.closed?.code === 1013, "a slow consumer is closed");
  const again = fakeSocket();
  attachChatSocket(again);
  again.emit(JSON.stringify({ chats: [chatA], afterSeq: 1 }));
  assert(again.sent[0]?.type === "text.delta", "frames remain replayable after a slow consumer is dropped");
  again.close();

  resetBus();
  const invalid = fakeSocket();
  attachChatSocket(invalid);
  invalid.emit("not-json");
  assert(invalid.closed?.code === 1008, "an invalid hello closes 1008");

  resetBus();
  console.log("bus replay ok");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) runBusTests();
