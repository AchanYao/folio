import type { Context } from "hono";
import type { FolioStore } from "./store/index.js";
import type { WorkflowEngine } from "./domain/workflow/engine.js";
import {
  EventQueryError,
  formatTaskEventSse,
  hasExplicitEventCursor,
  parseEventCursor,
  parseEventLimit,
  parseEventTail,
  parseEventTypes,
} from "./domain/task-events.js";
import type { TaskEventDto, TaskEventFilter } from "./store/task-events.js";
import { httpError } from "./errors.js";
import type { DeskAgentActor, FolioActor } from "./actors.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import { isClientTokenRowActive } from "./token-auth.js";

const HEARTBEAT_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const activeTokenStreams = new Map<string, Set<() => void>>();

export function disconnectTokenStreams(tokenId: string): void {
  const streams = activeTokenStreams.get(tokenId);
  if (!streams) return;
  for (const stop of [...streams]) {
    stop();
  }
}

export type StreamTokenBinding = {
  tokenId: string;
  expiresAt: string | null;
};

export function readEventFilter(c: Context): TaskEventFilter {
  try {
    const taskId = c.req.query("taskId");
    return {
      taskId: taskId && taskId.trim() ? taskId.trim() : undefined,
      types: parseEventTypes(c.req.query("types")),
      afterSeq: parseEventCursor(c.req.query("afterSeq"), c.req.header("last-event-id")),
      limit: parseEventLimit(c.req.query("limit")),
    };
  } catch (error) {
    if (error instanceof EventQueryError) throw httpError(400, "bad_field", error.errorKey, error.errorParams);
    throw error;
  }
}

export function readEventStreamFilter(c: Context): TaskEventFilter {
  const filter = readEventFilter(c);
  try {
    return {
      ...filter,
      tail: parseEventTail(c.req.query("tail")),
      hasExplicitCursor: hasExplicitEventCursor(c.req.query("afterSeq"), c.req.header("last-event-id")),
    };
  } catch (error) {
    if (error instanceof EventQueryError) throw httpError(400, "bad_field", error.errorKey, error.errorParams);
    throw error;
  }
}

export function listEvents(store: FolioStore, filter: TaskEventFilter) {
  return store.workflow.listTaskEvents(filter);
}

function openTaskEventStream(
  store: FolioStore,
  filter: TaskEventFilter,
  signal: AbortSignal,
  tokenBinding?: StreamTokenBinding,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let counted = false;
  let stopStream = () => {};
  const pending: TaskEventDto[] = [];
  let wake: (() => void) | null = null;
  const acquire = () => {
    if (counted) return;
    counted = true;
    store.observability.sseClientOpened();
  };
  const release = () => {
    if (!counted) return;
    counted = false;
    store.observability.sseClientClosed();
  };
  const matches = (event: TaskEventDto) => {
    if (filter.taskId && event.taskId !== filter.taskId) return false;
    if (filter.types && !filter.types.includes(event.type)) return false;
    return true;
  };
  const tokenStillValid = (): boolean => {
    if (!tokenBinding) return true;
    try {
      if (!store.db.open) return false;
      return isClientTokenRowActive(store.auth.getToken(tokenBinding.tokenId));
    } catch {
      return false;
    }
  };
  return new ReadableStream({
    start(controller) {
      acquire();
      const stop = () => {
        const alreadyClosed = closed;
        closed = true;
        unsubscribe();
        clearInterval(timer);
        if (expiryTimer !== undefined) {
          clearTimeout(expiryTimer);
          expiryTimer = undefined;
        }
        signal.removeEventListener("abort", stop);
        if (tokenBinding) {
          const set = activeTokenStreams.get(tokenBinding.tokenId);
          set?.delete(stop);
          if (set && set.size === 0) activeTokenStreams.delete(tokenBinding.tokenId);
        }
        wake?.();
        if (!alreadyClosed) {
          try {
            controller.close();
          } catch {
            // The client already went away.
          }
        }
        release();
      };
      stopStream = stop;
      try {
        if (tokenBinding) {
          let set = activeTokenStreams.get(tokenBinding.tokenId);
          if (!set) {
            set = new Set();
            activeTokenStreams.set(tokenBinding.tokenId, set);
          }
          set.add(stop);
        }
        const armExpiry = () => {
          if (closed || !tokenBinding?.expiresAt) return;
          const target = Date.parse(tokenBinding.expiresAt);
          if (!Number.isFinite(target)) {
            stop();
            return;
          }
          const remaining = target - Date.now();
          if (remaining <= 0) {
            stop();
            return;
          }
          const delay = Math.min(remaining, MAX_TIMEOUT_MS);
          expiryTimer = setTimeout(() => {
            expiryTimer = undefined;
            if (!tokenStillValid()) {
              stop();
              return;
            }
            armExpiry();
          }, delay);
          expiryTimer.unref?.();
        };
        const push = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            stop();
          }
        };
        if (signal.aborted || !tokenStillValid()) {
          stop();
          return;
        }
        armExpiry();
        if (closed) return;
        unsubscribe = store.onCommit((batch) => {
          for (const event of batch.events) {
            if (matches(event)) pending.push(event);
          }
          wake?.();
        });
        // Flush headers immediately so EventSource.onopen fires without waiting for the first heartbeat.
        push(": connected\n\n");
        if (closed) return;
        const seen = new Set<number>();
        let cursor = filter.afterSeq;
        if (filter.tail && !filter.hasExplicitCursor) {
          cursor = store.workflow.maxTaskEventSeq();
        } else {
          for (;;) {
            if (closed || !tokenStillValid()) {
              stop();
              return;
            }
            const page = store.workflow.listTaskEvents({ ...filter, afterSeq: cursor, limit: 200 });
            for (const event of page.events) {
              if (closed) return;
              seen.add(event.seq);
              push(formatTaskEventSse(event));
            }
            cursor = page.nextAfterSeq;
            if (!page.hasMore) break;
          }
        }
        if (closed) return;
        timer = setInterval(() => {
          if (!tokenStillValid()) {
            stop();
            return;
          }
          push(": ping\n\n");
        }, HEARTBEAT_MS);
        timer.unref?.();
        signal.addEventListener("abort", stop, { once: true });
        const pump = async () => {
          try {
            while (!closed) {
              if (!tokenStillValid()) {
                stop();
                return;
              }
              const batch = pending.splice(0).filter((event) => event.seq > cursor && !seen.has(event.seq));
              batch.sort((left, right) => left.seq - right.seq);
              if (batch.length > 0 && !tokenStillValid()) {
                stop();
                return;
              }
              for (const event of batch) {
                if (closed) return;
                seen.add(event.seq);
                cursor = Math.max(cursor, event.seq);
                push(formatTaskEventSse(event));
              }
              if (closed) return;
              if (pending.length > 0) continue;
              const pendingWake = Promise.withResolvers<void>();
              wake = pendingWake.resolve;
              if (closed) pendingWake.resolve();
              await pendingWake.promise;
              wake = null;
            }
          } catch {
            stop();
          }
        };
        void pump();
      } catch {
        stop();
      }
    },
    cancel() {
      stopStream();
    },
  });
}

export function eventStreamResponse(
  store: FolioStore,
  filter: TaskEventFilter,
  signal: AbortSignal,
  tokenBinding?: StreamTokenBinding,
): Response {
  return new Response(openTaskEventStream(store, filter, signal, tokenBinding), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

type AdminWorkflowActor = {
  kind: "agent";
  name: string;
  allowWorkflowAdmin: true;
  allowHumanStage: boolean;
  allowTasksAccept: boolean;
  allowBriefsDecide: boolean;
  tokenPermissions: ReadonlySet<TokenPermission>;
  tokenId: string;
};

type RunWorkflowActor = {
  kind: "agent";
  name: string;
  stageRunId: string;
  tokenId: string;
};

export function workflowActorFromAgent(actor: DeskAgentActor): AdminWorkflowActor;
export function workflowActorFromAgent(actor: Extract<FolioActor, { kind: "run" }>): RunWorkflowActor;
export function workflowActorFromAgent(actor: FolioActor): AdminWorkflowActor | RunWorkflowActor;
export function workflowActorFromAgent(actor: FolioActor): AdminWorkflowActor | RunWorkflowActor {
  if (actor.kind === "run") {
    return { kind: "agent", name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId };
  }
  return {
    kind: "agent",
    name: actor.name,
    allowWorkflowAdmin: true,
    allowHumanStage: actor.canApproveHumanStages,
    allowTasksAccept: actor.permissionSet.has("tasks:accept"),
    allowBriefsDecide: actor.permissionSet.has("briefs:decide"),
    tokenPermissions: actor.permissionSet,
    tokenId: actor.tokenId,
  };
}

export async function declareFromAgent(engine: WorkflowEngine, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  if (actor.kind === "run" && actor.taskId !== taskId) {
    throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
  }
  return engine.declareStageWait(taskId, workflowActorFromAgent(actor), body);
}
