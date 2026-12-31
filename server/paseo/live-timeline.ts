import type { ChatCursor, ChatFrame } from "@shared/dto/stage-chat.js";
import {
  afterCoverage, endFrameQueue, isArchivedTimelineAgent, nonEmptyString, nonNegativeInt, projectChatPage, projectLiveEntry, pushFrame, tailCoverage,
  type ChatFrameBody, type FrameQueue, type LiveTimelineOptions, type RawTimelineEvent, type RawTimelinePage, type TimelineHandle, type TimelineSubscription,
} from "./chat-projection.js";

export { notifyConnectionRetarget, onConnectionRetarget } from "./chat-projection.js";
const SNAPSHOT_LIMIT = 32;
const CATCHUP_LIMIT = 64;
const MAX_CATCHUP_PAGES = 16;
const MAX_LIVE_BUFFER = 256;
const MAX_RETIRED_EPOCHS = 64;
export type LiveTimelineStream = AsyncIterable<ChatFrame> & { close(): void; canEmit(): boolean };
export function timelinePageProblem(raw: RawTimelinePage, agentId: string): "invalid" | "agent_mismatch" | "archived" | null {
  if (!raw || typeof raw !== "object" || nonEmptyString(raw.error) !== null) return "invalid";
  if (raw.agentId !== agentId || !raw.agent || typeof raw.agent !== "object" || Array.isArray(raw.agent) || raw.agent.id !== agentId) return "agent_mismatch";
  if (isArchivedTimelineAgent(raw)) return "archived";
  if (nonEmptyString(raw.epoch) === null) return "invalid";
  return null;
}
function isValidRewind(raw: RawTimelineEvent): boolean {
  const e = raw.event;
  const seq = nonNegativeInt(e?.seq);
  const from = nonNegativeInt(e?.retireFromSeq);
  return e?.type === "rewind" && nonEmptyString(e.epoch) !== null && seq !== null && from !== null && from <= seq;
}
/** One serial recovery owner for a chat SSE stream. */
export function streamLiveTimeline(options: LiveTimelineOptions): LiveTimelineStream {
  const queue: FrameQueue = { items: [], done: false, wake: null };
  const redact = options.redact ?? ((value: string) => value);
  const binding = options.binding;
  let closed = false;
  let activeVersion = 1;
  let committed: ChatCursor | null = null;
  const startupEpoch = nonEmptyString(options.after?.epoch);
  const startupSeq = nonNegativeInt(options.after?.seq);
  let startupCursor: ChatCursor | null = startupEpoch !== null && startupSeq !== null ? { epoch: startupEpoch, seq: startupSeq } : null;
  let liveBuffer: RawTimelineEvent[] = [];
  let pendingResetReason: string | null = null;
  let lastEpoch: string | null = startupEpoch;
  const retiredEpochs = new Set<string>();
  let phase: "recovering" | "live" | "closed" = "recovering";
  let subscription: TimelineSubscription | null = null;
  let releaseSubscription: (() => void) | null = null;
  let cleanupSignals: (() => void) | null = null;
  let wakePump: (() => void) | null = null;
  const readyAbort = Promise.withResolvers<never>();
  readyAbort.promise.catch(() => undefined);
  let readySettled = false;

  const emit = (frame: ChatFrameBody): void => {
    if (closed || !fence()) return;
    pushFrame(queue, { connectionId: binding.connectionId, endpointGeneration: binding.endpointGeneration, agentId: binding.agentId, recoveryVersion: activeVersion, ...frame } as ChatFrame);
  };
  const invalidReason = (): string => {
    if (options.signal.aborted) return "aborted";
    if (!options.isCurrentRun()) return "run_changed";
    if (!options.isValid()) return options.invalidReason?.() ?? "connection_changed";
    return "connection_changed";
  };
  const dispose = (): void => {
    const release = releaseSubscription;
    releaseSubscription = null;
    release?.();
    cleanupSignals?.();
    cleanupSignals = null;
    options.signal.removeEventListener("abort", onAbort);
  };
  const stopReady = (): void => {
    if (readySettled) return;
    readySettled = true;
    readyAbort.reject(new Error("closed"));
  };
  const close = (reason: string): void => {
    if (closed) return;
    closed = true;
    phase = "closed";
    queue.items.length = 0;
    queue.items.push({ connectionId: binding.connectionId, endpointGeneration: binding.endpointGeneration, agentId: binding.agentId, recoveryVersion: activeVersion, type: "closed", reason } as ChatFrame);
    endFrameQueue(queue);
    dispose();
    stopReady();
    const wake = wakePump;
    wakePump = null;
    wake?.();
  };
  const fence = (): boolean => {
    if (closed) return false;
    if (options.signal.aborted) { close("aborted"); return false; }
    if (!options.isCurrentRun()) { close("run_changed"); return false; }
    if (!options.isValid()) { close(invalidReason()); return false; }
    return true;
  };
  function onAbort(): void { close("aborted"); }
  const kick = (): void => { const wake = wakePump; wakePump = null; wake?.(); };
  const recoverFor = (resetReason?: string): void => {
    if (closed) return;
    if (resetReason) pendingResetReason = resetReason;
    activeVersion += 1; phase = "recovering"; kick();
  };

  const retireEpoch = (epoch: string | null): void => {
    if (!epoch || retiredEpochs.has(epoch)) return;
    if (retiredEpochs.size >= MAX_RETIRED_EPOCHS) {
      const oldest = retiredEpochs.values().next().value;
      if (oldest !== undefined) retiredEpochs.delete(oldest);
    }
    retiredEpochs.add(epoch);
  };
  const stepWatermark = (epoch: string, seq: number): "ok" | "skip" | "recover" | "reset" => {
    if (retiredEpochs.has(epoch)) return "skip";
    if (!committed) return "recover";
    if (epoch !== committed.epoch) return "reset";
    if (seq <= committed.seq) return "skip";
    return seq === committed.seq + 1 ? "ok" : "recover";
  };
  const applyRow = (raw: RawTimelineEvent): "ok" | "recover" | "reset" => {
    if (raw.agentId !== binding.agentId) return "ok";
    const type = raw.event?.type;
    if (type === "rewind") {
      if (!isValidRewind(raw)) return "ok";
      const epoch = nonEmptyString(raw.event?.epoch)!;
      const seq = nonNegativeInt(raw.event?.seq)!;
      const retireFromSeq = nonNegativeInt(raw.event?.retireFromSeq)!;
      const step = stepWatermark(epoch, seq);
      if (step !== "ok") return step === "skip" ? "ok" : step;
      emit({ type: "rewind", epoch, retirement: { retireFromSeq, seq } });
      committed = { epoch, seq };
      return "ok";
    }
    if (type !== "timeline") return "ok";
    const seq = nonNegativeInt(raw.seq);
    if (seq === null) return "ok";
    const epoch = nonEmptyString(raw.epoch);
    if (!epoch) return "reset";
    const step = stepWatermark(epoch, seq);
    if (step !== "ok") return step === "skip" ? "ok" : step;
    const entry = projectLiveEntry(raw, seq, redact);
    if (entry) emit({ type: "entry", epoch, entry });
    committed = { epoch, seq };
    return "ok";
  };

  const handleLive = (raw: RawTimelineEvent): void => {
    const result = applyRow(raw);
    if (result === "recover") recoverFor();
    else if (result === "reset") recoverFor("epoch_changed");
  };
  const bufferLive = (raw: RawTimelineEvent): boolean => {
    if (liveBuffer.length >= MAX_LIVE_BUFFER) {
      liveBuffer = [];
      pendingResetReason ??= "buffer_overflow";
      activeVersion += 1;
      kick();
      return false;
    }
    liveBuffer.push(raw);
    return true;
  };
  const onRawEvent = (raw: RawTimelineEvent): void => {
    if (closed || !fence()) return;
    if (!raw || typeof raw !== "object" || raw.agentId !== binding.agentId) return;
    const event = raw.event;
    const type = event && typeof event === "object" ? event.type : undefined;
    if (type === "error") { close("subscription_error"); return; }
    if (type === "replacement") {
      if (!nonEmptyString(event?.epoch)) return;
      liveBuffer = [];
      pendingResetReason = "replacement";
      if (phase === "live") { recoverFor("replacement"); return; }
      activeVersion += 1;
      kick();
      return;
    }
    if (type === "subscription_restored") {
      if (phase === "live") recoverFor();
      else { activeVersion += 1; kick(); }
      return;
    }
    if (type === "rewind") {
      if (phase === "live") handleLive(raw);
      else if (isValidRewind(raw) && !retiredEpochs.has(nonEmptyString(event?.epoch)!) && bufferLive(raw)) { activeVersion += 1; kick(); }
      return;
    }
    if (type === "timeline") {
      if (phase === "live") handleLive(raw);
      else {
        const ep = nonEmptyString(raw.epoch);
        if (nonNegativeInt(raw.seq) !== null && (!ep || !retiredEpochs.has(ep))) bufferLive(raw);
      }
    }
  };
  const commitState = (version: number): "ok" | "discard" | "close" => closed ? "close" : version !== activeVersion ? "discard" : fence() ? "ok" : "close";
  const refetch = async (version: number, request: Parameters<TimelineHandle["refetch"]>[0]): Promise<RawTimelinePage | "discard" | "close"> => {
    const pre = commitState(version);
    if (pre !== "ok") return pre;
    let raw: RawTimelinePage;
    try { raw = await options.timeline.refetch(request); } catch {
      const state = commitState(version);
      if (state !== "ok") return state;
      close("timeline_error");
      return "close";
    }
    const post = commitState(version);
    if (post !== "ok") return post;
    const problem = timelinePageProblem(raw, binding.agentId);
    if (problem) { close(problem === "invalid" ? "timeline_error" : problem); return "close"; }
    return raw;
  };
  type Outcome = { kind: "committed" } | { kind: "fallback"; reason: string } | { kind: "discard" } | { kind: "close" };
  const runTail = async (version: number, reset: boolean, reason?: string): Promise<Outcome> => {
    const raw = await refetch(version, { direction: "tail", limit: SNAPSHOT_LIMIT, projection: "projected", wholeTurns: true });
    if (raw === "discard" || raw === "close") return { kind: raw };
    const state = commitState(version);
    if (state !== "ok") return { kind: state };
    const page = projectChatPage(raw, redact);
    const coverage = tailCoverage(page);
    if (!coverage) { close("non_advancing_cursor"); return { kind: "close" }; }
    if (lastEpoch && lastEpoch !== coverage.epoch) retireEpoch(lastEpoch);
    retiredEpochs.delete(coverage.epoch);
    lastEpoch = coverage.epoch;
    committed = coverage;
    if (reset) { pendingResetReason = null; emit({ type: "reset", page, reason: reason ?? "reset" }); }
    else emit({ type: "snapshot", page });
    return { kind: "committed" };
  };
  const runAfter = async (version: number, startCursor: ChatCursor): Promise<Outcome> => {
    let cursor = startCursor;
    for (let index = 0; index < MAX_CATCHUP_PAGES; index += 1) {
      const raw = await refetch(version, { direction: "after", cursor, limit: CATCHUP_LIMIT, projection: "projected", wholeTurns: true });
      if (raw === "discard" || raw === "close") return { kind: raw };
      const state = commitState(version);
      if (state !== "ok") return { kind: state };
      const page = projectChatPage(raw, redact);
      const next = afterCoverage(page, cursor);
      if ("fallback" in next) return { kind: "fallback", reason: next.fallback };
      emit({ type: "page", page });
      lastEpoch = next.cursor.epoch; committed = next.cursor; cursor = next.cursor;
      if (!page.hasNewer) return { kind: "committed" };
      if (index === MAX_CATCHUP_PAGES - 1) return { kind: "fallback", reason: "catchup_limit" };
    }
    return { kind: "fallback", reason: "catchup_limit" };
  };
  const drain = (version: number): { kind: "wait" } | { kind: "close"; reason: string } | { kind: "recover"; resetReason?: string } => {
    while (liveBuffer.length > 0) {
      if (closed || version !== activeVersion || !fence()) return { kind: "wait" };
      const raw = liveBuffer.shift()!;
      const type = raw.event?.type;
      if (type === "error") return { kind: "close", reason: "subscription_error" };
      if (type === "replacement") { liveBuffer = []; pendingResetReason = "replacement"; return { kind: "recover", resetReason: "replacement" }; }
      if (type === "subscription_restored") return { kind: "recover" };
      if (type === "rewind" || type === "timeline") {
        const result = applyRow(raw);
        if (result === "recover") return { kind: "recover" };
        if (result === "reset") { liveBuffer = []; return { kind: "recover", resetReason: "epoch_changed" }; }
      }
    }
    return { kind: "wait" };
  };

  const pump = async (): Promise<void> => {
    try {
      if (closed || options.signal.aborted) { close("aborted"); return; }
      try {
        subscription = options.timeline.subscribe(onRawEvent);
        releaseSubscription = () => { void subscription?.release().catch(() => undefined); };
      } catch {
        close("subscribe_failed");
        return;
      }
      try {
        await Promise.race([subscription.ready, readyAbort.promise]);
        readySettled = true;
      } catch {
        if (!closed) close(options.signal.aborted ? "aborted" : "subscribe_failed");
        return;
      }
      while (!closed) {
        if (!fence()) return;
        phase = "recovering";
        const version = activeVersion;
        const resetReason = pendingResetReason;
        if (resetReason) liveBuffer = [];
        const afterCursor = committed ?? startupCursor;
        const outcome = resetReason
          ? await runTail(version, true, resetReason)
          : afterCursor ? await runAfter(version, afterCursor) : await runTail(version, false);
        if (closed) return;
        if (version !== activeVersion) continue;
        if (outcome.kind === "discard") continue;
        if (outcome.kind === "close") return;
        if (outcome.kind === "fallback") { pendingResetReason = outcome.reason; activeVersion += 1; continue; }
        startupCursor = null;
        phase = "live";
        const drained = drain(version);
        if (closed) return;
        if (drained.kind === "close") { close(drained.reason); return; }
        if (drained.kind === "recover") {
          if (drained.resetReason) pendingResetReason = drained.resetReason;
          activeVersion += 1; phase = "recovering"; continue;
        }
        if (pendingResetReason || activeVersion !== version) continue;
        const wait = Promise.withResolvers<void>();
        wakePump = wait.resolve;
        await wait.promise;
      }
    } catch {
      if (!closed) close("timeline_error");
    } finally {
      dispose();
      endFrameQueue(queue);
    }
  };

  cleanupSignals = options.onConnectionSignal?.(() => { fence(); }) ?? null;
  options.signal.addEventListener("abort", onAbort, { once: true });
  void pump();

  return {
    close: () => close("closed"),
    canEmit: fence,
    [Symbol.asyncIterator](): AsyncIterator<ChatFrame> {
      return {
        async next(): Promise<IteratorResult<ChatFrame>> {
          for (;;) {
            if (!closed) fence();
            const frame = queue.items.shift();
            if (frame) return { value: frame, done: false };
            if (queue.done) return { value: undefined, done: true };
            const wait = Promise.withResolvers<void>();
            queue.wake = wait.resolve;
            await wait.promise;
          }
        },
        async return(): Promise<IteratorResult<ChatFrame>> {
          close("aborted");
          return { value: undefined, done: true };
        },
      };
    },
  };
}
