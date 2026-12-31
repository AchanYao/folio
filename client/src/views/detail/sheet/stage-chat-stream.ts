import type { ChatFrame } from "@shared/dto/stage-chat";
import { parseChatFrame } from "./stage-chat-api";

export type StageChatStreamHandlers = {
  onFrame: (frame: ChatFrame) => void;
  onOpen: () => void;
  onError: () => void;
};

export type StageChatStreamHandle = {
  ownerId: number;
  close: () => void;
};

const FRAME_EVENTS = ["snapshot", "reset", "page", "entry", "rewind", "closed"] as const;

let ownerSequence = 0;

/**
 * One browser owner per mount/reconnect. Frames from a closed owner are dropped
 * before parsing; the caller checks the bound session and its recovery version together.
 */
export function openStageChatStream(url: string, handlers: StageChatStreamHandlers): StageChatStreamHandle | null {
  if (typeof EventSource === "undefined") return null;
  const ownerId = ++ownerSequence;
  const source = new EventSource(url);
  let closed = false;

  const dispatch = (raw: unknown) => {
    if (closed || typeof raw !== "string") return;
    const frame = parseChatFrame(raw);
    if (!frame) return;
    handlers.onFrame(frame);
  };

  const listeners = FRAME_EVENTS.map((name) => {
    const listener = (event: Event) => dispatch((event as MessageEvent).data);
    source.addEventListener(name, listener);
    return { name, listener };
  });
  const messageListener = (event: Event) => dispatch((event as MessageEvent).data);
  source.addEventListener("message", messageListener);
  const openListener = () => { if (!closed) handlers.onOpen(); };
  const errorListener = () => { if (!closed) handlers.onError(); };
  source.addEventListener("open", openListener);
  source.addEventListener("error", errorListener);

  return {
    ownerId,
    close() {
      if (closed) return;
      closed = true;
      for (const { name, listener } of listeners) source.removeEventListener(name, listener);
      source.removeEventListener("message", messageListener);
      source.removeEventListener("open", openListener);
      source.removeEventListener("error", errorListener);
      source.close();
    },
  };
}
