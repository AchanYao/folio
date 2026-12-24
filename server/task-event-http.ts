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
  type TaskEventDto,
  type TaskEventFilter,
} from "./domain/task-events.js";
import { httpError } from "./errors.js";
import type { FolioActor } from "./actors.js";

const HEARTBEAT_MS = 15_000;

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

function openTaskEventStream(store: FolioStore, filter: TaskEventFilter, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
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
  return new ReadableStream({
    start(controller) {
      acquire();
      const stop = () => {
        const alreadyClosed = closed;
        closed = true;
        unsubscribe();
        clearInterval(timer);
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
      const push = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          stop();
        }
      };
      if (signal.aborted) {
        stop();
        return;
      }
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
          const page = store.workflow.listTaskEvents({ ...filter, afterSeq: cursor, limit: 200 });
          for (const event of page.events) {
            seen.add(event.seq);
            push(formatTaskEventSse(event));
          }
          cursor = page.nextAfterSeq;
          if (!page.hasMore) break;
        }
      }
      if (closed) return;
      timer = setInterval(() => push(": ping\n\n"), HEARTBEAT_MS);
      signal.addEventListener("abort", stop, { once: true });
      const pump = async () => {
        while (!closed) {
          const batch = pending.splice(0).filter((event) => event.seq > cursor && !seen.has(event.seq));
          batch.sort((left, right) => left.seq - right.seq);
          for (const event of batch) {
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
      };
      void pump();
    },
    cancel() {
      stopStream();
    },
  });
}

export function eventStreamResponse(store: FolioStore, filter: TaskEventFilter, signal: AbortSignal): Response {
  return new Response(openTaskEventStream(store, filter, signal), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

export function workflowActorFromAgent(actor: FolioActor) {
  if (actor.kind === "run") {
    return { kind: "agent" as const, name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId };
  }
  return { kind: "agent" as const, name: actor.name, allowWorkflowAdmin: true, tokenId: actor.tokenId };
}

export async function declareFromAgent(engine: WorkflowEngine, actor: FolioActor, taskId: string, body: Record<string, unknown>) {
  if (actor.kind === "run" && actor.taskId !== taskId) {
    throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
  }
  return engine.declareStageWait(taskId, workflowActorFromAgent(actor), body);
}
