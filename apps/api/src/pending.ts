export type AcceptedQueue = {
  id: string;
  opencodeMessageId: string | null;
};

export type MessageMarks = {
  ids: Set<string>;
  clientIds: Set<string>;
};

export type InboxQueue = {
  id: string;
  clientId: string | null;
  text: string;
};

export type PendingItem = {
  clientId: string;
  opencodeMessageId: string | null;
  text: string | null;
};

export function pendingQueues(accepts: AcceptedQueue[], messages: MessageMarks, inbox: InboxQueue[]): PendingItem[] {
  const textById = new Map<string, string>();
  const textByClient = new Map<string, string>();
  for (const item of inbox) {
    textById.set(item.id, item.text);
    if (item.clientId) textByClient.set(item.clientId, item.text);
  }
  const pending: PendingItem[] = [];
  for (const accept of accepts) {
    if (accept.opencodeMessageId && messages.ids.has(accept.opencodeMessageId)) continue;
    if (messages.clientIds.has(accept.id)) continue;
    const text =
      (accept.opencodeMessageId ? textById.get(accept.opencodeMessageId) : undefined) ?? textByClient.get(accept.id) ?? null;
    pending.push({ clientId: accept.id, opencodeMessageId: accept.opencodeMessageId, text });
  }
  return pending;
}
