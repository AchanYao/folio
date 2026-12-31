import type { ChatCursor, ChatFrame } from "@shared/dto/stage-chat.js";
import type { DriverTimelineStream } from "../../domain/ports/execution-driver.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";

const HEARTBEAT_MS = 15_000;

export function parseTimelineDirection(value: string | undefined): "tail" | "before" | "after" {
  if (value === undefined || value.trim() === "") return "tail";
  if (value === "tail" || value === "before" || value === "after") return value;
  throw httpError(400, "bad_field", "field.wrong_type", { label: "direction" });
}

export function parseTimelineLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 32;
  if (!/^\d+$/.test(value.trim())) throw httpError(400, "bad_field", "field.wrong_type", { label: "limit" });
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "limit" });
  }
  return limit;
}

export function parseTimelineCursor(
  epochValue: string | undefined,
  seqValue: string | undefined,
  epochLabel: string,
  seqLabel: string,
): ChatCursor | undefined {
  const epoch = epochValue?.trim() ?? "";
  const seqText = seqValue?.trim() ?? "";
  if (!epoch && !seqText) return undefined;
  if (!epoch || epoch.length > 200) throw httpError(400, "bad_field", "field.required", { label: epochLabel });
  if (!/^\d+$/.test(seqText)) throw httpError(400, "bad_field", "field.required", { label: seqLabel });
  const seq = Number(seqText);
  if (!Number.isSafeInteger(seq) || seq < 0) throw httpError(400, "bad_field", "event.query_cursor", { label: seqLabel });
  return { epoch, seq };
}

export function sseFrameStream(
  store: FolioStore,
  clientSignal: AbortSignal,
  open: (signal: AbortSignal) => DriverTimelineStream & { canEmit?: () => boolean },
  cleanup?: () => void,
): Response {
  const encoder = new TextEncoder();
  const local = new AbortController();
  let counted = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let finish = () => {};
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
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      acquire();
      const stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        clientSignal.removeEventListener("abort", stop);
        cleanup?.();
        local.abort();
        try { controller.close(); } catch { /* The client already went away. */ }
        release();
      };
      finish = stop;
      clientSignal.addEventListener("abort", stop, { once: true });
      if (clientSignal.aborted) {
        stop();
        return;
      }
      const push = (chunk: string) => {
        if (stopped) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { stop(); }
      };
      push(": connected\n\n");
      if (stopped) return;
      timer = setInterval(() => { push(": ping\n\n"); }, HEARTBEAT_MS);
      timer.unref?.();
      void (async () => {
        try {
          const frames = open(local.signal);
          for await (const frame of frames as AsyncIterable<ChatFrame>) {
            if (stopped) break;
            if (frame.type !== "closed" && frames.canEmit?.() === false) continue;
            push(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
            if (frame.type === "closed") break;
          }
        } catch {
          /* A transport error ends this SSE; the client owns reconnecting. */
        }
        stop();
      })();
    },
    cancel() {
      finish();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
