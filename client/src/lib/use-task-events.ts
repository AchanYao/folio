import { useEffect, useRef, useState } from "react";
import { TASK_EVENT_STREAM_TYPES } from "@shared/task-events";

export type TaskEventStreamStatus = "idle" | "live" | "degraded";

export type TaskEventSignal = {
  type: string;
  taskId: string | null;
};

const TASK_EVENT_DEBOUNCE_MS = 300;
const MAX_CONSECUTIVE_ERRORS = 2;

function parseEventSignal(raw: unknown, fallbackType: string): TaskEventSignal {
  if (typeof raw !== "string" || !raw) return { type: fallbackType, taskId: null };
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; taskId?: unknown };
    return {
      type: typeof parsed.type === "string" && parsed.type ? parsed.type : fallbackType,
      taskId: typeof parsed.taskId === "string" && parsed.taskId ? parsed.taskId : null,
    };
  } catch {
    return { type: fallbackType, taskId: null };
  }
}

export function useTaskEvents({
  enabled,
  onEvents,
}: {
  enabled: boolean;
  onEvents: (events: TaskEventSignal[]) => void;
}): TaskEventStreamStatus {
  const [status, setStatus] = useState<TaskEventStreamStatus>("idle");
  const onEventsRef = useRef(onEvents);
  onEventsRef.current = onEvents;

  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return;
    }
    if (typeof EventSource === "undefined") {
      setStatus("degraded");
      return;
    }
    const source = new EventSource("/api/task-events/stream?tail=1");
    let closed = false;
    let consecutiveErrors = 0;
    let flushTimer: number | undefined;
    const buffer: TaskEventSignal[] = [];

    const flush = () => {
      flushTimer = undefined;
      if (closed || buffer.length === 0) return;
      const batch = buffer.splice(0);
      onEventsRef.current(batch);
    };

    const enqueue = (event: MessageEvent<string>, fallbackType: string) => {
      if (closed) return;
      consecutiveErrors = 0;
      setStatus("live");
      buffer.push(parseEventSignal(event.data, fallbackType));
      if (flushTimer === undefined) {
        flushTimer = window.setTimeout(flush, TASK_EVENT_DEBOUNCE_MS);
      }
    };

    const handleOpen = () => {
      if (closed) return;
      consecutiveErrors = 0;
      setStatus("live");
    };

    const handleError = () => {
      if (closed) return;
      consecutiveErrors += 1;
      const sourceClosed = source.readyState === EventSource.CLOSED;
      // EventSource hides HTTP status codes; stop retrying quickly so fallback polling catches 401 expiry.
      if (sourceClosed || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        closed = true;
        source.close();
        if (flushTimer !== undefined) {
          window.clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        setStatus("degraded");
      }
    };

    const typedListeners = TASK_EVENT_STREAM_TYPES.map((type) => {
      const listener = (event: Event) => enqueue(event as MessageEvent<string>, type);
      source.addEventListener(type, listener);
      return { type, listener };
    });
    const messageListener = (event: MessageEvent<string>) => enqueue(event, "message");
    source.addEventListener("open", handleOpen);
    source.addEventListener("error", handleError);
    source.onmessage = messageListener;

    return () => {
      closed = true;
      if (flushTimer !== undefined) window.clearTimeout(flushTimer);
      source.removeEventListener("open", handleOpen);
      source.removeEventListener("error", handleError);
      for (const { type, listener } of typedListeners) {
        source.removeEventListener(type, listener);
      }
      source.onmessage = null;
      source.close();
    };
  }, [enabled]);

  return status;
}
