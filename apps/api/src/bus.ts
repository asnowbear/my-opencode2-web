export type Frame = {
  seq: number | null;
  chatId: string | null;
  type: "run_state" | "text.delta" | "text.ended" | "reasoning.delta" | "tool" | "shell";
  payload: unknown;
};

type Subscriber = {
  chats: Set<string>;
  queued: number;
  send: (frame: Frame) => number;
  close: () => void;
};

const subscribers = new Set<Subscriber>();

export function subscribe(send: (frame: Frame) => number, close: () => void) {
  const subscriber: Subscriber = { chats: new Set(), queued: 0, send, close };
  subscribers.add(subscriber);
  return {
    setChats(ids: string[]) {
      subscriber.chats = new Set(ids);
    },
    unsubscribe() {
      subscribers.delete(subscriber);
    },
  };
}

export function publish(frame: Frame) {
  for (const subscriber of [...subscribers]) {
    if (frame.chatId && !subscriber.chats.has(frame.chatId)) continue;
    const buffered = subscriber.send(frame);
    subscriber.queued = buffered === 0 ? 0 : subscriber.queued + 1;
    if (subscriber.queued > 200) {
      subscriber.close();
      subscribers.delete(subscriber);
    }
  }
}
