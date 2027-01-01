import { Buffer } from "node:buffer";
import { HttpError, httpError } from "../errors.js";
import type { PaseoBridge } from "./bridge.js";
import type { DaemonDictationEvent } from "./daemon-registry.js";
import type { CapturedControlSession } from "./workspace-ops.js";

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export const DEFAULT_DICTATION_IDLE_TIMEOUT_MS = 15_000;
export const DEFAULT_DICTATION_MAX_RECORDING_MS = 180_000;
export const DEFAULT_DICTATION_SERVER_RECORDING_GRACE_MS = 5_000;
export const DEFAULT_DICTATION_MAX_CHUNK_BYTES = 131_072; // 128 KiB
export const DEFAULT_DICTATION_MAX_STREAM_BYTES = 5_824_000; // ~182s 16kHz PCM16
export const DEFAULT_DICTATION_START_TIMEOUT_MS = 15_000;
export const DEFAULT_DICTATION_CHUNK_ACK_TIMEOUT_MS = 10_000;
export const DEFAULT_DICTATION_FINISH_TIMEOUT_MS = 90_000;
export const DEFAULT_DICTATION_MAX_PER_SESSION = 1;
export const DEFAULT_DICTATION_MAX_PER_CONNECTION = 2;
export const DEFAULT_DICTATION_MAX_GLOBAL = 4;

export type DictationManagerOptions = {
  bridge: PaseoBridge;
  idleTimeoutMs?: number;
  maxRecordingDurationMs?: number;
  serverRecordingGraceMs?: number;
  maxChunkRawBytes?: number;
  maxStreamRawBytes?: number;
  startTimeoutMs?: number;
  chunkAckTimeoutMs?: number;
  finishTimeoutMs?: number;
  maxPerSession?: number;
  maxPerConnection?: number;
  maxGlobal?: number;
};

export type ResolvedDictationLimits = {
  idleTimeoutMs: number;
  maxRecordingDurationMs: number;
  serverMaxRecordingMs: number;
  maxChunkRawBytes: number;
  maxStreamRawBytes: number;
  startTimeoutMs: number;
  chunkAckTimeoutMs: number;
  finishTimeoutMs: number;
  maxPerSession: number;
  maxPerConnection: number;
  maxGlobal: number;
};

export function resolveDictationLimits(opts: DictationManagerOptions): ResolvedDictationLimits {
  const maxRecordingDurationMs = opts.maxRecordingDurationMs ?? DEFAULT_DICTATION_MAX_RECORDING_MS;
  return {
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_DICTATION_IDLE_TIMEOUT_MS,
    maxRecordingDurationMs,
    serverMaxRecordingMs: maxRecordingDurationMs + (opts.serverRecordingGraceMs ?? DEFAULT_DICTATION_SERVER_RECORDING_GRACE_MS),
    maxChunkRawBytes: opts.maxChunkRawBytes ?? DEFAULT_DICTATION_MAX_CHUNK_BYTES,
    maxStreamRawBytes: opts.maxStreamRawBytes ?? DEFAULT_DICTATION_MAX_STREAM_BYTES,
    startTimeoutMs: opts.startTimeoutMs ?? DEFAULT_DICTATION_START_TIMEOUT_MS,
    chunkAckTimeoutMs: opts.chunkAckTimeoutMs ?? DEFAULT_DICTATION_CHUNK_ACK_TIMEOUT_MS,
    finishTimeoutMs: opts.finishTimeoutMs ?? DEFAULT_DICTATION_FINISH_TIMEOUT_MS,
    maxPerSession: opts.maxPerSession ?? DEFAULT_DICTATION_MAX_PER_SESSION,
    maxPerConnection: opts.maxPerConnection ?? DEFAULT_DICTATION_MAX_PER_CONNECTION,
    maxGlobal: opts.maxGlobal ?? DEFAULT_DICTATION_MAX_GLOBAL,
  };
}

export type PendingAckWaiter = {
  seq: number;
  resolve: (ackSeq: number) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type DictationStreamRecord = {
  dictationId: string;
  sessionId: string;
  connectionId: string;
  endpointGeneration: number;
  format: string;
  state: "starting" | "active" | "finishing" | "closed";
  nextExpectedSeq: number;
  lastAckSeq: number;
  chunkInFlight: boolean;
  totalRawBytes: number;
  captured: CapturedControlSession;
  idleTimer: ReturnType<typeof setTimeout> | null;
  maxDurationTimer: ReturnType<typeof setTimeout> | null;
  unsubConnectionStatus: (() => void) | null;
  unsubDictationEvents: (() => void) | null;
  pendingAck: PendingAckWaiter | null;
  abortWaiters: Set<(err: Error) => void>;
};

export function disconnectedError(): HttpError {
  return httpError(502, "dictation_host_disconnected", "dictation.host_disconnected");
}

export function timeoutError(): HttpError {
  return httpError(504, "dictation_timeout", "dictation.timeout");
}

export function streamError(redact: (value: string) => string, rawMessage?: string): HttpError {
  const reason = rawMessage?.trim() ? redact(rawMessage.trim()) : undefined;
  return httpError(
    502,
    "dictation_stream_error",
    "dictation.stream_error",
    undefined,
    reason ? { details: { reason } } : undefined,
  );
}

export function isNotLiveError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (code === "not_live" || code === "DAEMON_DISCONNECTED" || code === "DISCONNECTED") return true;
  if (error instanceof Error && /disconnect|not connected|socket closed/i.test(error.message)) return true;
  return false;
}

export function mapUpstreamDictationError(redact: (value: string) => string, error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (isNotLiveError(error)) return disconnectedError();
  if (error instanceof Error && /timeout|timed out/i.test(error.message)) return timeoutError();
  const message = error instanceof Error ? error.message : String(error);
  return streamError(redact, message);
}

export function validateAudioChunkBase64(audio: unknown, maxChunkRawBytes: number): number {
  if (typeof audio !== "string" || audio.length === 0 || audio.length % 4 !== 0 || !STRICT_BASE64_RE.test(audio)) {
    throw httpError(400, "dictation_invalid_audio", "dictation.invalid_audio");
  }
  const decoded = Buffer.from(audio, "base64");
  if (decoded.byteLength < 2 || decoded.byteLength % 2 !== 0) {
    throw httpError(400, "dictation_invalid_audio", "dictation.invalid_audio");
  }
  if (decoded.byteLength > maxChunkRawBytes) {
    throw httpError(413, "dictation_chunk_too_large", "dictation.chunk_too_large");
  }
  return decoded.byteLength;
}

export function sendChunkAndAwaitAck(
  record: DictationStreamRecord,
  seq: number,
  audio: string,
  timeoutMs: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const cleanup = () => {
      record.abortWaiters.delete(onAbort);
      if (record.pendingAck?.seq === seq) {
        clearTimeout(record.pendingAck.timer);
        record.pendingAck = null;
      }
    };
    const onAbort = (err: Error) => {
      cleanup();
      reject(err);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(timeoutError());
    }, timeoutMs);
    timer.unref?.();

    record.pendingAck = {
      seq,
      timer,
      resolve: (ackSeq) => {
        cleanup();
        resolve(ackSeq);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
    };
    record.abortWaiters.add(onAbort);

    try {
      record.captured.access.sendDictationStreamChunk!(record.dictationId, seq, audio, record.format);
    } catch (error) {
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function raceWithAbortAndTimeout<T>(
  record: DictationStreamRecord,
  work: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      record.abortWaiters.delete(onAbort);
      fn();
    };
    const onAbort = (err: Error) => done(() => reject(err));
    const timer = setTimeout(() => done(() => reject(timeoutError())), timeoutMs);
    timer.unref?.();
    record.abortWaiters.add(onAbort);
    work.then(
      (value) => done(() => resolve(value)),
      (error: unknown) => done(() => reject(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

export function clearRecordTimers(record: DictationStreamRecord): void {
  if (record.idleTimer) {
    clearTimeout(record.idleTimer);
    record.idleTimer = null;
  }
  if (record.maxDurationTimer) {
    clearTimeout(record.maxDurationTimer);
    record.maxDurationTimer = null;
  }
}

export function bestEffortCancelStream(record: DictationStreamRecord): void {
  try {
    if (record.captured.isValid()) {
      record.captured.access.cancelDictationStream?.(record.dictationId);
    }
  } catch {
    /* best effort cleanup */
  }
}

export function applyDictationEvent(
  record: DictationStreamRecord,
  event: DaemonDictationEvent,
  onAbort: (err: Error) => void,
): void {
  if (record.state === "closed" || event.payload.dictationId !== record.dictationId) return;
  if (event.type === "dictation_stream_ack") {
    if (event.payload.ackSeq > record.lastAckSeq) record.lastAckSeq = event.payload.ackSeq;
    if (record.pendingAck && event.payload.ackSeq >= record.pendingAck.seq) {
      const waiter = record.pendingAck;
      record.pendingAck = null;
      clearTimeout(waiter.timer);
      waiter.resolve(event.payload.ackSeq);
    }
    return;
  }
  if (event.type === "dictation_stream_error") {
    onAbort(streamError(record.captured.redact, event.payload.error));
  }
}
