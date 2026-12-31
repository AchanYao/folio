import type {
  ChatBinding, ChatCursor, ChatDelivery, ChatEntry, ChatFrame, ChatPage, ChatRetirement, ChatTimeline,
  StageChatDeliveryStatusResponse, StageChatSendResponse,
} from "@shared/dto/stage-chat";
import { stageChatCommentMessageId, stageChatMessageId, stageChatSubmissionIdFromRef } from "@shared/dto/stage-chat";
import { ApiError, api } from "@/lib/api";
import type { DisplayText } from "@/lib/messages";
import { completeDelivery } from "./stage-chat-types";

export const CHAT_SNAPSHOT_LIMIT = 32;
export const CHAT_PAGE_LIMIT = 32;
export const CHAT_CATCHUP_LIMIT = 64;
export const CHAT_MAX_CATCHUP_PAGES = 16;
export const CHAT_MAX_ANCHOR_PAGES = 4;

export type ChatPageDirection = "tail" | "before" | "after";

export type ChatPageQuery = {
  direction: ChatPageDirection;
  cursor?: ChatCursor | null;
  limit?: number;
  wholeTurns?: boolean;
};

export type StageChatSendOutcome =
  | { kind: "accepted"; status: StageChatSendResponse["status"]; delivery: ChatDelivery }
  | { kind: "unknown"; reason: string; delivery: ChatDelivery }
  | { kind: "rejected"; code: string; displayText: DisplayText };

export type ReconcileOutcome = StageChatDeliveryStatusResponse["status"];

export function timelinePath(taskId: string, runId: string, query: ChatPageQuery): string {
  const params = new URLSearchParams();
  params.set("direction", query.direction);
  if (query.cursor) {
    params.set("epoch", query.cursor.epoch);
    params.set("seq", String(query.cursor.seq));
  }
  params.set("limit", String(query.limit ?? CHAT_PAGE_LIMIT));
  if (query.wholeTurns) params.set("wholeTurns", "true");
  return `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/timeline?${params.toString()}`;
}

function unavailable(reason: string): ChatTimeline {
  return { available: false, reason, entries: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBinding(value: Record<string, unknown>): boolean {
  return typeof value.connectionId === "string" && value.connectionId.length > 0
    && typeof value.endpointGeneration === "number" && Number.isFinite(value.endpointGeneration)
    && typeof value.agentId === "string" && value.agentId.length > 0;
}

function isPage(value: Record<string, unknown>): boolean {
  const win = value.window;
  return typeof value.epoch === "string" && value.epoch.length > 0 && Array.isArray(value.entries)
    && isRecord(win) && typeof win.minSeq === "number" && typeof win.maxSeq === "number" && typeof win.nextSeq === "number"
    && typeof value.hasOlder === "boolean" && typeof value.hasNewer === "boolean";
}

/** The shared DTO is flat (`binding & page & {available:true}`); nested `{binding, page}` is tolerated too. */
export function parseChatTimeline(value: unknown): ChatTimeline {
  if (!isRecord(value)) return unavailable("unavailable");
  if (value.available !== true) {
    return unavailable(typeof value.reason === "string" && value.reason ? value.reason : "unavailable");
  }
  if (isBinding(value) && isPage(value)) {
    const flat = value as unknown as Extract<ChatTimeline, { available: true }>;
    return {
      available: true,
      connectionId: flat.connectionId,
      endpointGeneration: flat.endpointGeneration,
      agentId: flat.agentId,
      epoch: flat.epoch,
      window: flat.window,
      startCursor: flat.startCursor ?? null,
      endCursor: flat.endCursor ?? null,
      hasOlder: flat.hasOlder,
      hasNewer: flat.hasNewer,
      gap: Boolean(flat.gap),
      staleCursor: Boolean(flat.staleCursor),
      reset: Boolean(flat.reset),
      retirements: Array.isArray(flat.retirements) ? flat.retirements : [],
      entries: flat.entries,
    };
  }
  const nested = value as { binding?: unknown; page?: unknown };
  if (isRecord(nested.binding) && isBinding(nested.binding) && isRecord(nested.page) && isPage(nested.page)) {
    const page = nested.page;
    return {
      available: true,
      connectionId: nested.binding.connectionId as string,
      endpointGeneration: nested.binding.endpointGeneration as number,
      agentId: nested.binding.agentId as string,
      epoch: page.epoch as string,
      window: page.window as ChatPage["window"],
      startCursor: (page.startCursor as ChatCursor | null) ?? null,
      endCursor: (page.endCursor as ChatCursor | null) ?? null,
      hasOlder: page.hasOlder as boolean,
      hasNewer: page.hasNewer as boolean,
      gap: Boolean(page.gap),
      staleCursor: Boolean(page.staleCursor),
      reset: Boolean(page.reset),
      retirements: Array.isArray(page.retirements) ? page.retirements as ChatRetirement[] : [],
      entries: page.entries as ChatEntry[],
    };
  }
  return unavailable("unavailable");
}

export async function fetchChatTimeline(taskId: string, runId: string, query: ChatPageQuery): Promise<ChatTimeline> {
  try {
    const payload = await api.request<unknown>(timelinePath(taskId, runId, query));
    return parseChatTimeline(payload);
  } catch {
    return unavailable("request_failed");
  }
}

export function messagePath(taskId: string, runId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/messages`;
}

export function streamPath(taskId: string, runId: string, cursor: ChatCursor | null): string {
  const base = `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/stream`;
  if (!cursor) return base;
  const params = new URLSearchParams({ afterEpoch: cursor.epoch, afterSeq: String(cursor.seq) });
  return `${base}?${params.toString()}`;
}

export function statusPath(taskId: string, runId: string, messageId: string, binding: ChatBinding): string {
  const params = new URLSearchParams({
    connectionId: binding.connectionId,
    endpointGeneration: String(binding.endpointGeneration),
    agentId: binding.agentId,
  });
  return `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/messages/${encodeURIComponent(messageId)}/status?${params.toString()}`;
}

export function normalizeSendResponse(
  payload: unknown,
  binding: ChatBinding,
  messageId: string,
): { status: string; reason?: string; delivery: ChatDelivery } {
  const record = isRecord(payload) ? payload as { status?: unknown; reason?: unknown; messageId?: unknown; connectionId?: unknown; endpointGeneration?: unknown; agentId?: unknown } : {};
  const status = typeof record.status === "string" && record.status ? record.status : "unknown";
  const reason = typeof record.reason === "string" ? record.reason : undefined;
  const returned = completeDelivery({
    connectionId: typeof record.connectionId === "string" ? record.connectionId : undefined,
    endpointGeneration: typeof record.endpointGeneration === "number" ? record.endpointGeneration : undefined,
    agentId: typeof record.agentId === "string" ? record.agentId : undefined,
    messageId: typeof record.messageId === "string" ? record.messageId : undefined,
  });
  const matches = returned && returned.connectionId === binding.connectionId
    && returned.endpointGeneration === binding.endpointGeneration && returned.agentId === binding.agentId
    && returned.messageId === messageId;
  return { status, reason, delivery: matches ? returned : { ...binding, messageId } };
}

export async function sendStageChatMessage(
  taskId: string,
  runId: string,
  text: string,
  clientMessageId: string,
  binding: ChatBinding,
  options?: { activeTurnBehavior?: "queue" | "steer"; uploadIds?: string[] },
): Promise<StageChatSendOutcome> {
  const messageId = stageChatMessageId(runId, clientMessageId);
  const fallback: ChatDelivery = { ...binding, messageId };
  try {
    const payload = await api.request<unknown>(messagePath(taskId, runId), {
      method: "POST",
      body: JSON.stringify({
        text,
        clientMessageId,
        ...(options?.activeTurnBehavior ? { activeTurnBehavior: options.activeTurnBehavior } : {}),
        ...(options?.uploadIds?.length ? { uploadIds: options.uploadIds } : {}),
      }),
    });
    const normalized = normalizeSendResponse(payload, binding, messageId);
    if (normalized.status === "accepted_queued") {
      return { kind: "accepted", status: "accepted_queued", delivery: normalized.delivery };
    }
    return { kind: "unknown", reason: normalized.reason ?? "unconfirmed", delivery: normalized.delivery };
  } catch (error) {
    // Only an explicit client-side admission refusal proves the host never got the request.
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
      return { kind: "rejected", code: error.code, displayText: error.displayText };
    }
    return { kind: "unknown", reason: "unconfirmed", delivery: fallback };
  }
}

export function normalizeReconcileStatus(payload: unknown): ReconcileOutcome {
  if (!isRecord(payload)) return "unknown";
  const status = typeof payload.status === "string" ? payload.status : "unknown";
  if (status === "confirmed") {
    if (payload.source === "queue") return "confirmed_queued";
    if (payload.source === "timeline") return "confirmed_timeline";
    return "unknown";
  }
  switch (status) {
    case "confirmed_queued":
    case "confirmed_timeline":
    case "not_sent":
    case "absent_in_window":
    case "conflict":
    case "unknown":
    case "offline":
    case "endpoint_changed":
    case "target_changed":
    case "unavailable":
      return status;
    default:
      return "unknown";
  }
}

export async function fetchMessageStatus(
  taskId: string,
  runId: string,
  delivery: ChatDelivery,
): Promise<{ status: ReconcileOutcome; messageId?: string }> {
  try {
    const payload = await api.request<unknown>(statusPath(taskId, runId, delivery.messageId, delivery));
    if (!isRecord(payload) || payload.connectionId !== delivery.connectionId || payload.endpointGeneration !== delivery.endpointGeneration
      || payload.agentId !== delivery.agentId || typeof payload.messageId !== "string") return { status: "unknown" };
    if (payload.messageId !== delivery.messageId && (!stageChatSubmissionIdFromRef(runId, delivery.messageId)
      || !payload.messageId.startsWith(stageChatCommentMessageId(runId, "cmt_")))) return { status: "unknown" };
    return { status: normalizeReconcileStatus(payload), messageId: payload.messageId };
  } catch (error) {
    return { status: error instanceof ApiError && error.status === 400 ? "target_changed" : "unknown" };
  }
}

const FRAME_TYPES = new Set(["snapshot", "reset", "page", "entry", "rewind", "closed"]);

function frameBinding(record: Record<string, unknown>): ChatBinding | null {
  if (isBinding(record)) {
    return { connectionId: record.connectionId as string, endpointGeneration: record.endpointGeneration as number, agentId: record.agentId as string };
  }
  const nested = record.binding;
  if (isRecord(nested) && isBinding(nested)) {
    return { connectionId: nested.connectionId as string, endpointGeneration: nested.endpointGeneration as number, agentId: nested.agentId as string };
  }
  return null;
}

export function parseChatFrame(raw: string): ChatFrame | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isRecord(parsed) || typeof parsed.type !== "string" || !FRAME_TYPES.has(parsed.type)) return null;
  const binding = frameBinding(parsed);
  const recoveryVersion = parsed.recoveryVersion;
  if (typeof recoveryVersion !== "number" || !Number.isSafeInteger(recoveryVersion) || recoveryVersion < 0) return null;
  if (parsed.type === "closed") {
    if (!binding) return null;
    return {
      type: "closed", connectionId: binding.connectionId, endpointGeneration: binding.endpointGeneration, agentId: binding.agentId,
      recoveryVersion, reason: typeof parsed.reason === "string" ? parsed.reason : "closed",
    };
  }
  if (!binding) return null;
  const base = { connectionId: binding.connectionId, endpointGeneration: binding.endpointGeneration, agentId: binding.agentId, recoveryVersion };
  const page = isRecord(parsed.page) && isPage(parsed.page) ? parsed.page : null;
  switch (parsed.type) {
    case "snapshot":
      return page ? { ...base, type: "snapshot", page: page as unknown as ChatPage } : null;
    case "reset":
      return page ? { ...base, type: "reset", page: page as unknown as ChatPage, reason: typeof parsed.reason === "string" ? parsed.reason : "reset" } : null;
    case "page":
      return page ? { ...base, type: "page", page: page as unknown as ChatPage } : null;
    case "entry":
      return typeof parsed.epoch === "string" && isRecord(parsed.entry)
        ? { ...base, type: "entry", epoch: parsed.epoch, entry: parsed.entry as unknown as ChatEntry }
        : null;
    case "rewind":
      return typeof parsed.epoch === "string" && isRecord(parsed.retirement)
        && typeof parsed.retirement.retireFromSeq === "number" && typeof parsed.retirement.seq === "number"
        ? { ...base, type: "rewind", epoch: parsed.epoch, retirement: { retireFromSeq: parsed.retirement.retireFromSeq, seq: parsed.retirement.seq } }
        : null;
    default:
      return null;
  }
}
