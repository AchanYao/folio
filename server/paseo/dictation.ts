import {
  DICTATION_AUDIO_FORMAT,
  type DictationCancelResponseDto,
  type DictationChunkResponseDto,
  type DictationFinishResponseDto,
  type DictationStartResponseDto,
} from "@shared/dto/workspace-controls.js";
import { newId } from "../crypto.js";
import { HttpError, httpError } from "../errors.js";
import type { PaseoBridge } from "./bridge.js";
import type { DaemonConnectionStatus } from "./daemon-registry.js";
import {
  applyDictationEvent,
  bestEffortCancelStream,
  clearRecordTimers,
  disconnectedError,
  mapUpstreamDictationError,
  raceWithAbortAndTimeout,
  resolveDictationLimits,
  sendChunkAndAwaitAck,
  timeoutError,
  validateAudioChunkBase64,
  type DictationManagerOptions,
  type DictationStreamRecord,
  type ResolvedDictationLimits,
} from "./dictation-helpers.js";
import { captureDaemonControl } from "./workspace-ops.js";

export type { DictationManagerOptions } from "./dictation-helpers.js";

export class DictationManager {
  private readonly bridge: PaseoBridge;
  private readonly limits: ResolvedDictationLimits;
  private readonly streams = new Map<string, DictationStreamRecord>();
  private unsubWorkflowState: (() => void) | null = null;
  private closed = false;

  constructor(opts: DictationManagerOptions) {
    this.bridge = opts.bridge;
    this.limits = resolveDictationLimits(opts);
    this.unsubWorkflowState = this.bridge.onWorkflowConnectionState((connectionId, state) => {
      if (!state.ready) this.abortConnection(connectionId);
    });
  }

  activeStreamCount(): number {
    return this.streams.size;
  }

  async start(input: {
    sessionId: string;
    connectionId: string;
    endpointGeneration: number;
    format?: unknown;
  }): Promise<DictationStartResponseDto> {
    if (this.closed) throw disconnectedError();
    const format = input.format === undefined ? DICTATION_AUDIO_FORMAT : input.format;
    if (typeof format !== "string" || format !== DICTATION_AUDIO_FORMAT) {
      throw httpError(400, "dictation_unsupported_format", "dictation.unsupported_format");
    }
    const captured = captureDaemonControl(this.bridge, input.connectionId, input.endpointGeneration);
    const features = captured.access.getServerInfoFeatures();
    if (
      !features.dictation
      || typeof captured.access.startDictationStream !== "function"
      || typeof captured.access.sendDictationStreamChunk !== "function"
      || typeof captured.access.finishDictationStream !== "function"
      || typeof captured.access.cancelDictationStream !== "function"
    ) {
      throw httpError(409, "dictation_unsupported", "dictation.unsupported");
    }

    this.assertConcurrencyCapacity(input.sessionId, input.connectionId);

    const dictationId = newId("dct");
    const record: DictationStreamRecord = {
      dictationId,
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      endpointGeneration: input.endpointGeneration,
      format,
      state: "starting",
      nextExpectedSeq: 0,
      lastAckSeq: -1,
      chunkInFlight: false,
      totalRawBytes: 0,
      captured,
      idleTimer: null,
      maxDurationTimer: null,
      unsubConnectionStatus: null,
      unsubDictationEvents: null,
      pendingAck: null,
      abortWaiters: new Set(),
    };
    this.streams.set(dictationId, record);

    try {
      this.attachSubscriptions(record);
      if (record.state !== "starting" || !captured.isValid()) throw disconnectedError();
      await raceWithAbortAndTimeout(record, captured.access.startDictationStream(dictationId, format), this.limits.startTimeoutMs);
      if (record.state !== "starting" || !captured.isValid()) throw disconnectedError();
      record.state = "active";
      this.resetIdleTimer(record);
      this.armMaxDurationTimer(record);
      return {
        dictationId,
        format,
        maxDurationMs: this.limits.maxRecordingDurationMs,
        idleTimeoutMs: this.limits.idleTimeoutMs,
        chunkMaxBytes: this.limits.maxChunkRawBytes,
      };
    } catch (error) {
      if (!this.isClosed(record)) {
        bestEffortCancelStream(record);
        this.cleanupStream(record);
      }
      throw mapUpstreamDictationError(record.captured.redact, error);
    }
  }

  async sendChunk(input: {
    sessionId: string;
    connectionId: string;
    endpointGeneration: number;
    dictationId: string;
    seq: unknown;
    audio: unknown;
    format: unknown;
  }): Promise<DictationChunkResponseDto> {
    const record = this.requireOwnedStream(input.dictationId, input.sessionId, input.connectionId, input.endpointGeneration);
    if (record.state !== "active") throw httpError(409, "dictation_not_active", "dictation.not_active");
    if (record.chunkInFlight) throw httpError(409, "dictation_chunk_in_flight", "dictation.chunk_in_flight");
    if (typeof input.format !== "string" || input.format !== record.format) {
      throw httpError(400, "dictation_unsupported_format", "dictation.unsupported_format");
    }
    if (typeof input.seq !== "number" || !Number.isSafeInteger(input.seq)) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "seq" });
    }
    if (input.seq < 0 || input.seq !== record.nextExpectedSeq) {
      throw httpError(409, "dictation_seq_mismatch", "dictation.seq_mismatch");
    }
    const rawBytes = validateAudioChunkBase64(input.audio, this.limits.maxChunkRawBytes);
    if (record.totalRawBytes + rawBytes > this.limits.maxStreamRawBytes) {
      bestEffortCancelStream(record);
      this.cleanupStream(record);
      throw httpError(413, "dictation_duration_exceeded", "dictation.duration_exceeded");
    }
    if (!record.captured.isValid()) {
      const err = disconnectedError();
      this.abortStream(record, err);
      throw err;
    }

    this.resetIdleTimer(record);
    record.chunkInFlight = true;
    const seq = input.seq;
    const audio = input.audio as string;
    try {
      const ackSeq = await sendChunkAndAwaitAck(record, seq, audio, this.limits.chunkAckTimeoutMs);
      if (record.state !== "active" || !record.captured.isValid()) throw disconnectedError();
      record.chunkInFlight = false;
      record.totalRawBytes += rawBytes;
      record.nextExpectedSeq = seq + 1;
      this.resetIdleTimer(record);
      return { ok: true, seq, ackSeq };
    } catch (error) {
      record.chunkInFlight = false;
      if (!this.isClosed(record)) {
        if (error instanceof HttpError && error.code === "dictation_timeout") bestEffortCancelStream(record);
        this.cleanupStream(record);
      }
      throw mapUpstreamDictationError(record.captured.redact, error);
    }
  }

  async finish(input: {
    sessionId: string;
    connectionId: string;
    endpointGeneration: number;
    dictationId: string;
    finalSeq: unknown;
  }): Promise<DictationFinishResponseDto> {
    const record = this.requireOwnedStream(input.dictationId, input.sessionId, input.connectionId, input.endpointGeneration);
    if (record.state !== "active") throw httpError(409, "dictation_not_active", "dictation.not_active");
    if (record.chunkInFlight) throw httpError(409, "dictation_chunk_in_flight", "dictation.chunk_in_flight");
    if (typeof input.finalSeq !== "number" || !Number.isSafeInteger(input.finalSeq) || input.finalSeq < 0) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "finalSeq" });
    }
    if (record.nextExpectedSeq === 0) throw httpError(400, "dictation_no_audio", "dictation.no_audio");
    if (input.finalSeq !== record.nextExpectedSeq - 1) {
      throw httpError(409, "dictation_seq_mismatch", "dictation.seq_mismatch");
    }
    if (!record.captured.isValid()) {
      const err = disconnectedError();
      this.abortStream(record, err);
      throw err;
    }

    record.state = "finishing";
    clearRecordTimers(record);

    try {
      const result = await raceWithAbortAndTimeout(
        record,
        record.captured.access.finishDictationStream!(record.dictationId, input.finalSeq),
        this.limits.finishTimeoutMs,
      );
      this.cleanupStream(record);
      return { dictationId: record.dictationId, text: typeof result.text === "string" ? result.text : "" };
    } catch (error) {
      if (!this.isClosed(record)) {
        if (error instanceof HttpError && error.code === "dictation_timeout") bestEffortCancelStream(record);
        this.cleanupStream(record);
      }
      throw mapUpstreamDictationError(record.captured.redact, error);
    }
  }

  cancel(input: {
    sessionId: string;
    connectionId: string;
    endpointGeneration: number;
    dictationId: string;
  }): DictationCancelResponseDto {
    const record = this.requireOwnedStream(input.dictationId, input.sessionId, input.connectionId, input.endpointGeneration);
    bestEffortCancelStream(record);
    this.abortStream(record, httpError(409, "dictation_not_active", "dictation.not_active"));
    return { ok: true };
  }

  cancelSession(sessionId: string): void {
    for (const record of [...this.streams.values()].filter((r) => r.sessionId === sessionId)) {
      bestEffortCancelStream(record);
      this.abortStream(record, httpError(409, "dictation_not_active", "dictation.not_active"));
    }
  }

  abortConnection(connectionId: string): void {
    for (const record of [...this.streams.values()].filter((r) => r.connectionId === connectionId)) {
      this.abortStream(record, disconnectedError());
    }
  }

  close(): void {
    this.closed = true;
    this.unsubWorkflowState?.();
    this.unsubWorkflowState = null;
    for (const record of [...this.streams.values()]) {
      bestEffortCancelStream(record);
      this.abortStream(record, disconnectedError());
    }
  }

  private isClosed(record: DictationStreamRecord): boolean {
    return record.state === "closed";
  }

  private assertConcurrencyCapacity(sessionId: string, connectionId: string): void {
    if (this.streams.size >= this.limits.maxGlobal) throw httpError(429, "dictation_busy", "dictation.busy");
    let sessionCount = 0;
    let connectionCount = 0;
    for (const record of this.streams.values()) {
      if (record.sessionId === sessionId) sessionCount += 1;
      if (record.connectionId === connectionId) connectionCount += 1;
    }
    if (sessionCount >= this.limits.maxPerSession || connectionCount >= this.limits.maxPerConnection) {
      throw httpError(429, "dictation_busy", "dictation.busy");
    }
  }

  private requireOwnedStream(
    dictationId: string,
    sessionId: string,
    connectionId: string,
    endpointGeneration: number,
  ): DictationStreamRecord {
    const record = this.streams.get(dictationId);
    if (!record || record.sessionId !== sessionId || record.connectionId !== connectionId || record.endpointGeneration !== endpointGeneration) {
      throw httpError(404, "dictation_not_found", "dictation.not_found");
    }
    return record;
  }

  private attachSubscriptions(record: DictationStreamRecord): void {
    const { access } = record.captured;
    if (typeof access.subscribeConnectionStatus === "function") {
      let seenInitial = false;
      let initialState: DaemonConnectionStatus | undefined;
      const unsubStatus = access.subscribeConnectionStatus((status) => {
        if (!seenInitial) {
          seenInitial = true;
          initialState = status;
          if (status.status !== "connected") this.abortStream(record, disconnectedError());
          return;
        }
        if (status.status !== "connected" || status !== initialState) {
          this.abortStream(record, disconnectedError());
        }
      });
      if (this.isClosed(record)) {
        unsubStatus();
        return;
      }
      record.unsubConnectionStatus = unsubStatus;
    }
    if (typeof access.subscribeDictationEvents === "function") {
      const unsubEvents = access.subscribeDictationEvents((event) =>
        applyDictationEvent(record, event, (err) => this.abortStream(record, err)),
      );
      if (this.isClosed(record)) {
        unsubEvents();
        return;
      }
      record.unsubDictationEvents = unsubEvents;
    }
  }

  private resetIdleTimer(record: DictationStreamRecord): void {
    if (record.idleTimer) clearTimeout(record.idleTimer);
    if (record.state !== "active") {
      record.idleTimer = null;
      return;
    }
    record.idleTimer = setTimeout(() => {
      if (record.state !== "active") return;
      bestEffortCancelStream(record);
      this.abortStream(record, timeoutError());
    }, this.limits.idleTimeoutMs);
    record.idleTimer.unref?.();
  }

  private armMaxDurationTimer(record: DictationStreamRecord): void {
    if (record.maxDurationTimer) clearTimeout(record.maxDurationTimer);
    record.maxDurationTimer = setTimeout(() => {
      if (record.state !== "active") return;
      bestEffortCancelStream(record);
      this.abortStream(record, httpError(413, "dictation_duration_exceeded", "dictation.duration_exceeded"));
    }, this.limits.serverMaxRecordingMs);
    record.maxDurationTimer.unref?.();
  }

  private abortStream(record: DictationStreamRecord, error: Error): void {
    if (record.state === "closed") return;
    const ack = record.pendingAck;
    record.pendingAck = null;
    const waiters = [...record.abortWaiters];
    record.abortWaiters.clear();
    this.cleanupStream(record);
    if (ack) {
      clearTimeout(ack.timer);
      ack.reject(error);
    }
    for (const rejectWaiter of waiters) rejectWaiter(error);
  }

  private cleanupStream(record: DictationStreamRecord): void {
    record.state = "closed";
    record.chunkInFlight = false;
    clearRecordTimers(record);
    if (record.pendingAck) {
      clearTimeout(record.pendingAck.timer);
      record.pendingAck = null;
    }
    record.unsubConnectionStatus?.();
    record.unsubConnectionStatus = null;
    record.unsubDictationEvents?.();
    record.unsubDictationEvents = null;
    this.streams.delete(record.dictationId);
  }
}
