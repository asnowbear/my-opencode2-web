import { z } from "zod";

export type Frame = {
  seq: number;
  chatId: string | null;
  type: "run_state" | "text.delta" | "text.ended" | "reasoning.delta" | "tool" | "shell";
  payload: unknown;
};

export const RETAINED_FRAMES = 2000;
const SLOW_CONSUMER = 200;

type Subscriber = {
  chats: Set<string>;
  queued: number;
  live: boolean;
  held: Frame[];
  send: (frame: Frame) => number;
  close: () => void;
};

const subscribers = new Set<Subscriber>();
const retained: Frame[] = [];
let nextSeq = 0;

export function resetBus() {
  nextSeq = 0;
  retained.length = 0;
  subscribers.clear();
}

export function headSeq() {
  return nextSeq;
}

export function publish(input: Omit<Frame, "seq">) {
  const frame: Frame = { ...input, seq: (nextSeq += 1) };
  retained.push(frame);
  if (retained.length > RETAINED_FRAMES) retained.shift();
  for (const subscriber of [...subscribers]) {
    if (!subscriber.live) {
      subscriber.held.push(frame);
      if (subscriber.held.length > SLOW_CONSUMER) {
        subscriber.close();
        subscribers.delete(subscriber);
      }
      continue;
    }
    if (frame.chatId && !subscriber.chats.has(frame.chatId)) continue;
    deliver(subscriber, frame);
  }
  return frame;
}

export type Replay = { gap: false; frames: Frame[] } | { gap: true; seq: number };

export function replay(afterSeq: number, chats: ReadonlySet<string>): Replay {
  if (afterSeq <= 0) return { gap: false, frames: [] };
  if (afterSeq > nextSeq) return { gap: true, seq: nextSeq };
  if (retained.length === 0) return afterSeq === nextSeq ? { gap: false, frames: [] } : { gap: true, seq: nextSeq };
  const oldest = retained[0]?.seq ?? 1;
  if (afterSeq < oldest - 1) return { gap: true, seq: nextSeq };
  return {
    gap: false,
    frames: retained.filter((frame) => frame.seq > afterSeq && (!frame.chatId || chats.has(frame.chatId))),
  };
}

function deliver(subscriber: Subscriber, frame: Frame) {
  if (!subscribers.has(subscriber)) return;
  const buffered = subscriber.send(frame);
  subscriber.queued = buffered === 0 ? 0 : subscriber.queued + 1;
  if (subscriber.queued > SLOW_CONSUMER) {
    subscriber.close();
    subscribers.delete(subscriber);
  }
}

export function subscribe(send: (frame: Frame) => number, close: () => void) {
  const subscriber: Subscriber = { chats: new Set(), queued: 0, live: false, held: [], send, close };
  subscribers.add(subscriber);
  return {
    setChats(ids: string[], afterSeq = 0): Replay {
      subscriber.chats = new Set(ids);
      if (subscriber.live) return { gap: false, frames: [] };
      const result = replay(afterSeq, subscriber.chats);
      if (result.gap) return result;
      const sent = new Set<number>();
      for (const frame of result.frames) {
        deliver(subscriber, frame);
        sent.add(frame.seq);
      }
      subscriber.live = true;
      const pending = subscriber.held.splice(0);
      for (const frame of pending) {
        if (sent.has(frame.seq) || frame.seq <= afterSeq) continue;
        if (frame.chatId && !subscriber.chats.has(frame.chatId)) continue;
        deliver(subscriber, frame);
      }
      return result;
    },
    gapCursor() {
      const pending = subscriber.held.filter((frame) => !frame.chatId || subscriber.chats.has(frame.chatId));
      const first = pending[0]?.seq;
      return first ? first - 1 : nextSeq;
    },
    resume() {
      if (subscriber.live) return;
      const pending = subscriber.held.splice(0).filter((frame) => !frame.chatId || subscriber.chats.has(frame.chatId));
      subscriber.live = true;
      for (const frame of pending) deliver(subscriber, frame);
    },
    unsubscribe() {
      subscribers.delete(subscriber);
    },
  };
}

const hello = z.object({
  chats: z.array(z.string().uuid()),
  afterSeq: z.number().int().nonnegative().optional(),
});

type ChatSocket = {
  bufferedAmount: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  on: (event: "message" | "close", listener: (raw?: unknown) => void) => void;
};

export function parseHello(raw: unknown) {
  return hello.parse(JSON.parse(String(raw)));
}

export function attachChatSocket(socket: ChatSocket) {
  const subscription = subscribe(
    (frame) => {
      socket.send(JSON.stringify(frame));
      return socket.bufferedAmount;
    },
    () => socket.close(1013, "slow consumer"),
  );
  socket.on("message", (raw) => {
    try {
      const parsed = parseHello(raw);
      const afterSeq = parsed.afterSeq ?? 0;
      const result = subscription.setChats(parsed.chats, afterSeq);
      if (result.gap) {
        socket.send(JSON.stringify({ seq: subscription.gapCursor(), chatId: null, type: "gap", payload: { afterSeq } }));
        subscription.resume();
      }
    } catch {
      socket.close(1008, "invalid hello");
    }
  });
  socket.on("close", () => subscription.unsubscribe());
}
