export type ChatBinding = { connectionId: string; endpointGeneration: number; agentId: string };
export type ChatDelivery = ChatBinding & { messageId: string };
export type ChatCursor = { epoch: string; seq: number };
export type ChatRetirement = { retireFromSeq: number; seq: number };

export type ChatEntryImageDto = {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
};

export type ChatEntry = {
  seq: number;
  startSeq?: number;
  sourceSeqRanges?: { startSeq: number; endSeq: number }[];
  turnId?: string | null;
  kind: "user" | "assistant" | "reasoning" | "tool" | "status";
  text: string;
  timestamp: string;
  clientMessageId?: string;
  messageId?: string;
  images?: ChatEntryImageDto[];
};

export type ChatPage = {
  epoch: string;
  window: { minSeq: number; maxSeq: number; nextSeq: number };
  startCursor: ChatCursor | null;
  endCursor: ChatCursor | null;
  hasOlder: boolean;
  hasNewer: boolean;
  gap: boolean;
  staleCursor: boolean;
  reset: boolean;
  retirements: ChatRetirement[];
  entries: ChatEntry[];
};

export type ChatTimeline = (ChatBinding & ChatPage & { available: true })
  | { available: false; reason: string; entries: [] };

export type ChatFrame = ChatBinding & { recoveryVersion: number } & (
  | { type: "snapshot" | "page"; page: ChatPage }
  | { type: "reset"; page: ChatPage; reason: string }
  | { type: "entry"; epoch: string; entry: ChatEntry }
  | { type: "rewind"; epoch: string; retirement: ChatRetirement }
  | { type: "closed"; reason: string }
);

const CHAT_MESSAGE_PREFIX = "folio-chat:";
const FREE_CHAT_MESSAGE_PREFIX = "folio-free:";

export function stageChatMessageId(runId: string, clientMessageId: string): string {
  return `${CHAT_MESSAGE_PREFIX}${runId}:${clientMessageId.toLowerCase()}`;
}

export function freeChatMessageId(agentId: string, clientMessageId: string): string {
  return `${FREE_CHAT_MESSAGE_PREFIX}${agentId}:${clientMessageId.toLowerCase()}`;
}

export function stageChatCommentMessageId(runId: string, commentId: string): string {
  return `${CHAT_MESSAGE_PREFIX}${runId}:comment:${commentId}`;
}

/** Read-only reference used when the response did not reveal the saved comment ID. Never sent to Paseo. */
export function stageChatSubmissionRef(runId: string, submissionId: string): string {
  return `${CHAT_MESSAGE_PREFIX}${runId}:submission:${submissionId}`;
}

export function stageChatSubmissionIdFromRef(runId: string, messageId: string): string | null {
  const prefix = stageChatSubmissionRef(runId, "");
  const id = messageId.startsWith(prefix) ? messageId.slice(prefix.length) : "";
  return /^[a-f0-9]{32}$/.test(id) ? id : null;
}

export function parseStageChatMessageRunId(messageId: string | null | undefined): string | null {
  if (!messageId?.startsWith(CHAT_MESSAGE_PREFIX)) return null;
  const sep = messageId.indexOf(":", CHAT_MESSAGE_PREFIX.length);
  return sep > CHAT_MESSAGE_PREFIX.length && sep < messageId.length - 1
    ? messageId.slice(CHAT_MESSAGE_PREFIX.length, sep) : null;
}

export function isRunWorkTurnMessageId(messageId: string | null | undefined, runId: string): boolean {
  return parseStageChatMessageRunId(messageId) === runId;
}

export function sameChatBinding(left: ChatBinding, right: ChatBinding): boolean {
  return left.connectionId === right.connectionId && left.endpointGeneration === right.endpointGeneration && left.agentId === right.agentId;
}

export function chatDeliveryKey(delivery: ChatDelivery): string {
  return `${delivery.connectionId}\0${delivery.endpointGeneration}\0${delivery.agentId}\0${delivery.messageId}`;
}

export type StageChatCommentInput = { expectedRunId: string; mode: "work_turn" };

export type StageChatSendResponse = ChatDelivery & (
  | { status: "accepted_queued" }
  | { status: "unknown"; reason: "unconfirmed" }
);

export type StageChatDeliveryStatusResponse = ChatDelivery & (
  | { status: "confirmed_queued"; source: "queue" }
  | { status: "confirmed_timeline"; source: "timeline" }
  | { status: "not_sent" | "absent_in_window" | "conflict" | "unknown" | "offline" | "endpoint_changed" | "target_changed" | "unavailable" }
);
