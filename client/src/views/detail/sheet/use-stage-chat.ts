import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommentDto } from "@shared/dto/collaboration";
import type { ChatBinding, ChatDelivery, ChatFrame } from "@shared/dto/stage-chat";
import { stageChatMessageId } from "@shared/dto/stage-chat";
import {
  CHAT_CATCHUP_LIMIT, CHAT_MAX_ANCHOR_PAGES, CHAT_MAX_CATCHUP_PAGES, CHAT_PAGE_LIMIT, CHAT_SNAPSHOT_LIMIT,
  fetchChatTimeline, fetchMessageStatus, sendStageChatMessage, streamPath, type ReconcileOutcome,
} from "./stage-chat-api";
import {
  attributeSessionEntries, attributionRuns, sessionRuns,
} from "./stage-chat-attribution";
import { buildActiveChatItems, buildKnownDeliveryKeys, buildRouteLinks } from "./stage-chat-links";
import {
  buildReconciledReceipts, buildVisibleLocalItems, createClientMessageId, deliveryBinding, reconcileKey,
  submissionReceipt, type ReconcileRecord,
} from "./stage-chat-receipts";
import {
  applyChatPage, applyLiveEntry, applyRewindFrame, applySnapshot, createChatTimelineState, frameBindingOf,
  mergeChatEntries, pageAdvanceSeq, timelineBindingOf, timelineCursor, timelinePageOf, type ChatTimelineState,
} from "./stage-chat-timeline";
import { openStageChatStream, type StageChatStreamHandle } from "./stage-chat-stream";
import {
  interactiveCapable, isOpenRun, runBinding, sameBinding, sessionKey, type ChatStreamStatus, type SheetRun,
} from "./stage-chat-types";
import { buildFolds, type HistoryState } from "./sheet-stage-folds";
import type { SheetLocalItem, SheetStageFold, SheetTimelineController } from "./sheet-types";

const RECONNECT_DELAY_MS = 800;
const MAX_RECONNECT_ATTEMPTS = 2;
const TERMINAL_REASONS = new Set([
  "endpoint_changed", "run_changed", "run_inactive", "unsupported", "unsupported_driver", "archived",
  "agent_mismatch", "connection_missing", "binding_missing", "binding_mismatch",
]);
const GAP_FREE_RESET_REASONS = new Set(["retry", "resume", "owner_changed"]);

export type SheetStageInput = { id: string; name: string; position: number; status?: string; kind?: string };

function terminalReason(reason: string): boolean {
  return TERMINAL_REASONS.has(reason);
}

export function useStageChat({
  taskId,
  runs,
  stages,
  comments,
  currentRunId,
  currentStageId,
  closed,
  visible,
}: {
  taskId: string;
  runs: SheetRun[];
  stages: SheetStageInput[];
  comments: CommentDto[];
  currentRunId: string | null;
  currentStageId: string | null;
  closed: boolean;
  visible: boolean;
}): SheetTimelineController {
  const activeRun = useMemo(() => runs.find((run) => run.id === currentRunId) ?? null, [runs, currentRunId]);
  const activeBinding = useMemo(() => (activeRun ? runBinding(activeRun) : null), [activeRun]);
  const activeBindingRef = useRef(activeBinding);
  activeBindingRef.current = activeBinding;
  const bindingKey = activeBinding ? sessionKey(activeBinding) : "";
  const bindingKeyRef = useRef(bindingKey);
  bindingKeyRef.current = bindingKey;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const prevVisibleRef = useRef(visible);
  const interactive = Boolean(activeRun && interactiveCapable(activeRun));
  const canChat = Boolean(activeRun && activeBinding && interactive && isOpenRun(activeRun) && !closed);
  const canSend = canChat && !activeRun?.autoRejectParked;
  const activeRunId = activeRun?.id ?? null;

  const [timeline, setTimeline] = useState<ChatTimelineState>(createChatTimelineState);
  const timelineRef = useRef(timeline);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [fatal, setFatal] = useState(false);
  const [established, setEstablished] = useState(false);
  const establishedRef = useRef(false);
  const [streamStatus, setStreamStatus] = useState<ChatStreamStatus>("idle");
  const [gapNotice, setGapNotice] = useState(false);
  const [localItems, setLocalItems] = useState<SheetLocalItem[]>([]);
  const [reconcileByKey, setReconcileByKey] = useState<Record<string, ReconcileRecord>>({});
  const [reconciling, setReconciling] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [expandedFolds, setExpandedFolds] = useState<Set<string>>(() => new Set());
  const [historyBySession, setHistoryBySession] = useState<Record<string, HistoryState>>({});
  const historyRef = useRef(historyBySession);
  historyRef.current = historyBySession;
  const historyRequestRef = useRef<Record<string, number>>({});
  const loadingEarlierRef = useRef(false);
  const anchorPagesRef = useRef(0);
  const effectGenRef = useRef(0);
  const ownerRef = useRef(0);
  const versionRef = useRef(0);
  const taskRef = useRef(taskId);
  taskRef.current = taskId;
  const visibilityControlRef = useRef<{ pause: () => void; resume: () => void } | null>(null);
  const retryRef = useRef<(() => void) | null>(null);

  const commit = useCallback((next: ChatTimelineState) => {
    timelineRef.current = next;
    setTimeline(next);
  }, []);

  // Receipts belong to the task only; binding or visibility changes must never clear unresolved state.
  useEffect(() => {
    setLocalItems([]);
    setReconcileByKey({});
    setReconciling(false);
    setExpandedFolds(new Set());
  }, [taskId]);

  // Timeline cache belongs to (task, session binding); a rebind invalidates in-flight reads.
  useEffect(() => {
    ownerRef.current += 1;
    versionRef.current += 1;
    historyRequestRef.current = {};
    historyRef.current = {};
    setHistoryBySession({});
    setGapNotice(false);
    setAvailable(null);
    setUnavailableReason(null);
    setFatal(false);
    setEstablished(false);
    establishedRef.current = false;
    setStreamStatus("idle");
    anchorPagesRef.current = 0;
    const fresh = createChatTimelineState();
    timelineRef.current = fresh;
    setTimeline(fresh);
  }, [taskId, bindingKey]);

  useEffect(() => {
    const runId = activeRunId;
    const binding = activeBindingRef.current;
    if (!canChat || !runId || !binding) {
      visibilityControlRef.current = null;
      retryRef.current = null;
      setStreamStatus("idle");
      return;
    }
    const chatRunId = runId;
    const gen = ++effectGenRef.current;
    ownerRef.current += 1;
    let disposed = false;
    let stream: StageChatStreamHandle | null = null;
    let reconnectTimer: number | null = null;
    let recoveryInFlight = false;
    let recoveryQueued = false;
    let lastRecoveryVersion = 0;
    let retryAttempt = 0;
    let initialDone = timelineRef.current.epoch !== null;
    const cachedSession = timelineRef.current.epoch !== null;
    let recover: (reason: string) => Promise<void> = async () => {};

    const isCurrent = () => !disposed && effectGenRef.current === gen;
    const bumpVersion = () => { versionRef.current += 1; };
    const closeStream = () => {
      if (stream) { stream.close(); stream = null; }
    };
    const clearTimer = () => {
      if (reconnectTimer !== null) { window.clearTimeout(reconnectTimer); reconnectTimer = null; }
    };
    function failTerminal(reason: string) {
      closeStream();
      clearTimer();
      establishedRef.current = false;
      setEstablished(false);
      setAvailable(false);
      setFatal(true);
      setUnavailableReason(reason);
      setStreamStatus("unavailable");
    }
    function scheduleReconnect() {
      if (!isCurrent() || reconnectTimer !== null) return;
      const delay = Math.min(RECONNECT_DELAY_MS * (2 ** retryAttempt), 8000);
      retryAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!visibleRef.current) { setStreamStatus("idle"); return; }
        void recover("reconnect");
      }, delay);
    }
    function handleTransient(reason: string) {
      if (!isCurrent()) return;
      setUnavailableReason(reason);
      if (!establishedRef.current) {
        closeStream();
        setAvailable(false);
        setStreamStatus("unavailable");
        return;
      }
      if (retryAttempt >= MAX_RECONNECT_ATTEMPTS) { setStreamStatus("unavailable"); return; }
      setStreamStatus("reconnecting");
      scheduleReconnect();
    }
    function openStream() {
      closeStream();
      if (!isCurrent()) return;
      if (!visibleRef.current) { setStreamStatus("idle"); return; }
      ownerRef.current += 1;
      // Recovery versions are monotonic only inside one SSE owner; a new stream restarts its own generation.
      lastRecoveryVersion = 0;
      const handle = openStageChatStream(
        streamPath(taskId, chatRunId, timelineCursor(timelineRef.current)),
        {
          onOpen: () => { if (!isCurrent()) return; retryAttempt = 0; setStreamStatus("live"); },
          onError: () => { if (!isCurrent()) return; closeStream(); handleTransient("offline"); },
          onFrame: handleFrame,
        },
      );
      if (!handle) { setStreamStatus("idle"); return; }
      stream = handle;
    }
    function handleFrame(frame: ChatFrame) {
      if (!isCurrent() || !sameBinding(frameBindingOf(frame), binding)) return;
      if (frame.recoveryVersion < lastRecoveryVersion) return;
      if (frame.recoveryVersion > lastRecoveryVersion) {
        lastRecoveryVersion = frame.recoveryVersion;
        // A higher recovery generation fences any in-flight before read on this owner.
        bumpVersion();
      }
      if (frame.type === "closed") {
        closeStream();
        if (terminalReason(frame.reason)) failTerminal(frame.reason);
        else handleTransient(frame.reason || "offline");
        return;
      }
      switch (frame.type) {
        case "snapshot":
          bumpVersion();
          commit(applySnapshot(frame.page, null));
          setGapNotice(false);
          setStreamStatus("live");
          return;
        case "reset":
          bumpVersion();
          commit(applySnapshot(frame.page, frame.reason));
          setGapNotice(true);
          setStreamStatus("live");
          return;
        case "page": {
          if (frame.page.retirements.length > 0) bumpVersion();
          const state = timelineRef.current;
          const invalid = (state.epoch !== null && frame.page.epoch !== state.epoch)
            || frame.page.reset || frame.page.staleCursor || frame.page.gap;
          if (invalid) {
            setGapNotice(true);
            void recover("gap");
            return;
          }
          commit(applyChatPage(state, frame.page, "append"));
          setStreamStatus("live");
          return;
        }
        case "entry": {
          const outcome = applyLiveEntry(timelineRef.current, frame.epoch, frame.entry);
          if (outcome.stale) return;
          if (outcome.gap) { setGapNotice(true); void recover("gap"); return; }
          commit(outcome.state);
          return;
        }
        case "rewind": {
          const outcome = applyRewindFrame(timelineRef.current, frame.epoch, frame.retirement);
          if (outcome.stale) return;
          if (outcome.gap) { setGapNotice(true); void recover("gap"); return; }
          bumpVersion();
          commit(outcome.state);
          return;
        }
      }
    }
    recover = async (reason: string) => {
      if (!isCurrent()) return;
      if (recoveryInFlight) { recoveryQueued = true; return; }
      if (!visibleRef.current) { setStreamStatus("idle"); return; }
      recoveryInFlight = true;
      bumpVersion();
      closeStream();
      setStreamStatus("reconnecting");
      let resetNeeded = timelineRef.current.epoch === null;
      try {
        while (!resetNeeded) {
          const state = timelineRef.current;
          const cursor = timelineCursor(state);
          if (!cursor || state.epoch === null) { resetNeeded = true; break; }
          let caughtUp = false;
          let seq = cursor.seq;
          for (let pageIndex = 0; pageIndex < CHAT_MAX_CATCHUP_PAGES; pageIndex += 1) {
            const res = await fetchChatTimeline(taskId, chatRunId, {
              direction: "after", cursor: { epoch: state.epoch, seq }, limit: CHAT_CATCHUP_LIMIT,
            });
            if (!isCurrent()) return;
            if (!visibleRef.current) { setStreamStatus("idle"); return; }
            if (!res.available) {
              if (terminalReason(res.reason)) failTerminal(res.reason);
              else handleTransient(res.reason);
              return;
            }
            if (!sameBinding(timelineBindingOf(res), binding)) { failTerminal("binding_mismatch"); return; }
            const page = timelinePageOf(res);
            if (page.epoch !== state.epoch || page.reset || page.staleCursor || page.gap) { resetNeeded = true; break; }
            const advance = pageAdvanceSeq(page, "after");
            if (advance === null || advance < seq || (advance === seq && page.hasNewer)) { resetNeeded = true; break; }
            const next = applyChatPage(timelineRef.current, page, "append");
            commit(next);
            seq = next.watermark;
            if (!page.hasNewer) { caughtUp = true; break; }
            if (pageIndex === CHAT_MAX_CATCHUP_PAGES - 1) resetNeeded = true;
          }
          if (caughtUp) { resetNeeded = false; break; }
          break;
        }
        if (resetNeeded) {
          const freshPage = await fetchChatTimeline(taskId, chatRunId, {
            direction: "tail", limit: CHAT_SNAPSHOT_LIMIT, wholeTurns: true,
          });
          if (!isCurrent()) return;
          if (!freshPage.available) {
            if (terminalReason(freshPage.reason)) failTerminal(freshPage.reason);
            else handleTransient(freshPage.reason);
            return;
          }
          if (!sameBinding(timelineBindingOf(freshPage), binding)) { failTerminal("binding_mismatch"); return; }
          bumpVersion();
          commit(applySnapshot(timelinePageOf(freshPage), reason));
          setGapNotice(!GAP_FREE_RESET_REASONS.has(reason));
        } else {
          setGapNotice(false);
        }
        setAvailable(true);
        setUnavailableReason(null);
        setFatal(false);
        establishedRef.current = true;
        setEstablished(true);
      } finally {
        recoveryInFlight = false;
      }
      if (!isCurrent()) return;
      if (recoveryQueued) { recoveryQueued = false; await recover(reason); return; }
      if (!visibleRef.current) { setStreamStatus("idle"); return; }
      retryAttempt = 0;
      setStreamStatus("live");
      openStream();
    };

    const retryFn = () => {
      if (!isCurrent()) return;
      retryAttempt = 0;
      clearTimer();
      if (visibleRef.current) void recover("retry");
    };
    const pause = () => {
      if (!isCurrent()) return;
      clearTimer();
      closeStream();
      ownerRef.current += 1;
      setStreamStatus("idle");
    };
    const resume = () => {
      if (!isCurrent() || !visibleRef.current) return;
      retryAttempt = 0;
      clearTimer();
      if (!initialDone && !cachedSession) return;
      void recover("resume");
    };
    visibilityControlRef.current = { pause, resume };
    retryRef.current = retryFn;

    if (cachedSession) {
      setAvailable(true);
      setStreamStatus(visibleRef.current ? "reconnecting" : "idle");
      if (visibleRef.current) void recover("owner_changed");
    } else {
      setStreamStatus(visibleRef.current ? "connecting" : "idle");
      void (async () => {
        const res = await fetchChatTimeline(taskId, chatRunId, {
          direction: "tail", limit: CHAT_SNAPSHOT_LIMIT, wholeTurns: true,
        });
        if (!isCurrent()) return;
        initialDone = true;
        if (!res.available) {
          if (terminalReason(res.reason)) failTerminal(res.reason);
          else {
            setAvailable(false);
            setUnavailableReason(res.reason);
            setStreamStatus("unavailable");
          }
          return;
        }
        if (!sameBinding(timelineBindingOf(res), binding)) { failTerminal("binding_mismatch"); return; }
        setAvailable(true);
        setUnavailableReason(null);
        setFatal(false);
        establishedRef.current = true;
        setEstablished(true);
        commit(applySnapshot(timelinePageOf(res), null));
        if (visibleRef.current) openStream();
        else setStreamStatus("idle");
      })();
    }

    return () => {
      disposed = true;
      clearTimer();
      closeStream();
      ownerRef.current += 1;
      if (visibilityControlRef.current?.pause === pause) visibilityControlRef.current = null;
      if (retryRef.current === retryFn) retryRef.current = null;
    };
  }, [taskId, activeRunId, bindingKey, canChat, commit]);

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (wasVisible === visible) return;
    const control = visibilityControlRef.current;
    if (!control) return;
    if (visible) control.resume();
    else control.pause();
  }, [visible]);

  const loadEarlier = useCallback(async (findAnchor = false) => {
    if (loadingEarlierRef.current || !visibleRef.current || !canChat) return;
    const state = timelineRef.current;
    const runId = activeRunId;
    const binding = activeBindingRef.current;
    if (!runId || !binding || state.epoch === null || !state.startCursor) return;
    if (findAnchor && anchorPagesRef.current >= CHAT_MAX_ANCHOR_PAGES) return;
    const requestTask = taskId;
    const requestKey = bindingKeyRef.current;
    const requestOwner = ownerRef.current;
    const requestVersion = versionRef.current;
    const requestEpoch = state.epoch;
    const requestCursor = state.startCursor;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    if (findAnchor) anchorPagesRef.current += 1;
    try {
      const res = await fetchChatTimeline(taskId, runId, {
        direction: "before", cursor: requestCursor, limit: CHAT_PAGE_LIMIT, wholeTurns: true,
      });
      // Fence against task/run/binding changes, a new SSE owner and any control version bump (reset/rewind/rebind).
      if (taskRef.current !== requestTask || bindingKeyRef.current !== requestKey) return;
      if (ownerRef.current !== requestOwner || versionRef.current !== requestVersion) return;
      if (!res.available || !sameBinding(timelineBindingOf(res), binding)) return;
      const page = timelinePageOf(res);
      if (page.reset || page.staleCursor || page.gap || page.epoch !== requestEpoch) return;
      const latest = timelineRef.current;
      if (latest.epoch !== requestEpoch) return;
      if (!latest.startCursor || latest.startCursor.epoch !== requestCursor.epoch || latest.startCursor.seq !== requestCursor.seq) return;
      commit(applyChatPage(latest, page, "prepend"));
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlier(false);
    }
  }, [taskId, activeRunId, canChat, commit]);

  const loadHistory = useCallback(async (run: SheetRun, binding: ChatBinding, mode: "tail" | "before") => {
    const key = sessionKey(binding);
    const previous = historyRef.current[key];
    if (previous?.loading) return;
    if (mode === "before" && (!previous?.startCursor || !previous.hasOlder)) return;
    const base: HistoryState = previous ?? {
      binding, epoch: null, entries: [], hasOlder: false, startCursor: null, loading: false, loaded: false, unavailableReason: null,
    };
    const optimistic: HistoryState = { ...base, binding, loading: true };
    const requestSeq = (historyRequestRef.current[key] ?? 0) + 1;
    historyRequestRef.current[key] = requestSeq;
    historyRef.current = { ...historyRef.current, [key]: optimistic };
    setHistoryBySession(historyRef.current);
    const stale = () => taskRef.current !== taskId || historyRequestRef.current[key] !== requestSeq;
    try {
      const res = await fetchChatTimeline(taskId, run.id, mode === "tail"
        ? { direction: "tail", limit: CHAT_SNAPSHOT_LIMIT, wholeTurns: true }
        : { direction: "before", cursor: base.startCursor, limit: CHAT_PAGE_LIMIT, wholeTurns: true });
      if (stale()) return;
      let next: HistoryState;
      if (!res.available || !sameBinding(timelineBindingOf(res), binding)) {
        next = { ...optimistic, loading: false, loaded: true, unavailableReason: res.available ? "binding_mismatch" : res.reason };
      } else {
        const page = timelinePageOf(res);
        if (mode === "tail") {
          next = {
            binding, epoch: page.epoch, entries: page.entries, hasOlder: page.hasOlder, startCursor: page.startCursor,
            loading: false, loaded: true, unavailableReason: null,
          };
        } else if (!previous || base.epoch !== page.epoch || page.reset || page.staleCursor || page.gap) {
          next = { ...optimistic, loading: false, loaded: true };
        } else {
          next = {
            ...base,
            entries: mergeChatEntries(base.entries, page.entries, false),
            hasOlder: page.hasOlder,
            startCursor: page.startCursor,
            loading: false,
            loaded: true,
            unavailableReason: null,
          };
        }
      }
      historyRef.current = { ...historyRef.current, [key]: next };
      setHistoryBySession(historyRef.current);
    } catch {
      if (stale()) return;
      historyRef.current = {
        ...historyRef.current,
        [key]: { ...optimistic, loading: false, loaded: true, unavailableReason: "request_failed" },
      };
      setHistoryBySession(historyRef.current);
    }
  }, [taskId]);

  const activeSession = useMemo(() => {
    if (!activeBinding) return null;
    const ordered = sessionRuns(runs, activeBinding);
    const attribution = attributeSessionEntries({
      entries: timeline.entries,
      runs: attributionRuns(ordered),
      binding: activeBinding,
    });
    return { ordered, attribution };
  }, [activeBinding, runs, timeline.entries]);

  useEffect(() => {
    if (!activeBinding || !activeRunId || !canChat || !activeSession || loadingEarlier || !visible) return;
    if (activeSession.ordered.length < 2) return;
    if (!timeline.hasOlder || !timeline.startCursor) return;
    if (activeSession.attribution.missingAnchorRunIds.length === 0) return;
    void loadEarlier(true);
  }, [activeBinding, activeRunId, canChat, activeSession, timeline.hasOlder, timeline.startCursor, loadEarlier, loadingEarlier, visible]);

  const routeLinks = useMemo(() => buildRouteLinks({
    comments, runs, activeBinding, activeEntries: timeline.entries, historyBySession,
  }), [comments, runs, activeBinding, timeline.entries, historyBySession]);

  const activeItems = useMemo(() => buildActiveChatItems({
    activeBinding, activeRunId, entries: timeline.entries, attribution: activeSession?.attribution ?? null, links: routeLinks,
  }), [activeBinding, activeRunId, timeline.entries, activeSession, routeLinks]);

  const knownDeliveryKeys = useMemo(
    () => buildKnownDeliveryKeys(activeBinding, timeline.entries, historyBySession),
    [activeBinding, timeline.entries, historyBySession],
  );

  const visibleLocalItems = useMemo(() => buildVisibleLocalItems({
    localItems, reconcileByKey, activeRunId, comments, runs, knownDeliveryKeys,
  }), [localItems, reconcileByKey, activeRunId, comments, runs, knownDeliveryKeys]);

  const unknownItems = useMemo(
    () => visibleLocalItems.filter((item) => item.state === "unknown"),
    [visibleLocalItems],
  );

  const reconciledReceipts = useMemo(() => buildReconciledReceipts(reconcileByKey), [reconcileByKey]);

  const reconcile = useCallback(async (item: SheetLocalItem) => {
    if (!item.runId) return;
    const requestTask = taskId;
    const requested: ChatDelivery = { ...item.binding, messageId: item.messageId };
    setReconciling(true);
    let outcome: ReconcileOutcome = "unknown";
    let returnedId: string | undefined;
    try {
      const result = await fetchMessageStatus(taskId, item.runId, requested);
      outcome = result.status;
      returnedId = result.messageId;
    } catch {
      outcome = "unknown";
    }
    if (taskRef.current !== requestTask) return;
    setReconciling(false);
    const actual = returnedId && returnedId !== item.messageId ? { ...item.binding, messageId: returnedId } : null;
    const record: ReconcileRecord = { outcome, delivery: actual, requested };
    setReconcileByKey((current) => {
      const next: Record<string, ReconcileRecord> = { ...current, [reconcileKey(item.runId, item.messageId)]: record };
      if (actual) next[reconcileKey(item.runId, actual.messageId)] = record;
      return next;
    });
    if (outcome === "not_sent") {
      setLocalItems((current) => current.filter((entry) => !(entry.key === item.key && entry.source === "chat")));
    } else if (actual) {
      setLocalItems((current) => current.map((entry) => (entry.key === item.key && entry.source === "chat"
        ? { ...entry, messageId: actual.messageId, binding: deliveryBinding(actual), reconcile: outcome }
        : entry)));
    } else {
      setLocalItems((current) => current.map((entry) => (entry.key === item.key ? { ...entry, reconcile: outcome } : entry)));
    }
  }, [taskId]);

  const recordUnknownSubmission = useCallback((input: { submissionId: string; runId: string; text: string }) => {
    if (taskRef.current !== taskId || input.runId !== activeRunId || !activeBinding) return;
    const receipt = submissionReceipt(input, activeBinding);
    setLocalItems((current) => (current.some((entry) => entry.messageId === receipt.messageId && entry.runId === input.runId)
      ? current
      : [...current, receipt]));
  }, [taskId, activeRunId, activeBinding]);

  const sendChat = useCallback(async (text: string, options?: { activeTurnBehavior?: "queue" | "steer"; uploadIds?: string[] }) => {
    if (!canSend || !activeRun || !activeBinding) return { kind: "rejected" as const, displayText: "" };
    const requestTask = taskId;
    const clientMessageId = createClientMessageId();
    const messageId = stageChatMessageId(activeRun.id, clientMessageId);
    const item: SheetLocalItem = {
      key: `local:${messageId}`, messageId, clientMessageId, text, at: new Date().toISOString(),
      runId: activeRun.id, binding: activeBinding, state: "pending", source: "chat", reason: null, reconcile: null,
    };
    setLocalItems((current) => [...current, item]);
    const outcome = await sendStageChatMessage(taskId, activeRun.id, text, clientMessageId, activeBinding, options);
    if (taskRef.current !== requestTask) {
      return outcome.kind === "accepted" ? { kind: "accepted" as const }
        : outcome.kind === "unknown" ? { kind: "unknown" as const }
          : { kind: "rejected" as const, displayText: outcome.displayText };
    }
    if (outcome.kind === "accepted") {
      setLocalItems((current) => current.map((entry) => (entry.messageId === messageId
        ? { ...entry, state: "queued", binding: deliveryBinding(outcome.delivery), messageId: outcome.delivery.messageId }
        : entry)));
      return { kind: "accepted" as const };
    }
    if (outcome.kind === "unknown") {
      setLocalItems((current) => current.map((entry) => (entry.messageId === messageId
        ? { ...entry, state: "unknown", reason: outcome.reason, binding: deliveryBinding(outcome.delivery), messageId: outcome.delivery.messageId }
        : entry)));
      return { kind: "unknown" as const };
    }
    setLocalItems((current) => current.filter((entry) => entry.messageId !== messageId));
    return { kind: "rejected" as const, displayText: outcome.displayText };
  }, [canSend, activeRun, activeBinding, taskId]);

  const folds = useMemo<SheetStageFold[]>(() => buildFolds({
    stages,
    runs,
    currentStageId,
    activeRunId,
    activeBinding,
    activeEntries: timeline.entries,
    activeSession,
    activeHasOlder: timeline.hasOlder && available === true && canChat,
    history: historyBySession,
    expanded: expandedFolds,
    hiddenBySession: routeLinks.hiddenBySession,
    commentBySeqBySession: routeLinks.commentBySeqBySession,
    loadingEarlier,
    onExpand: (foldKey: string, run: SheetRun | null, binding: ChatBinding | null) => {
      const sameSession = Boolean(binding && activeBinding && sessionKey(binding) === sessionKey(activeBinding) && canChat);
      const next = new Set(expandedFolds);
      if (next.has(foldKey)) next.delete(foldKey);
      else {
        next.add(foldKey);
        if (run && binding && !sameSession) {
          const existing = historyRef.current[sessionKey(binding)];
          if (!existing || (!existing.loaded && !existing.loading)) void loadHistory(run, binding, "tail");
        }
      }
      setExpandedFolds(next);
    },
    onLoadEarlier: (run: SheetRun | null, binding: ChatBinding | null, sameSession: boolean) => {
      if (!binding) return;
      if (sameSession) void loadEarlier();
      else if (run) void loadHistory(run, binding, "before");
    },
  }), [
    stages, runs, currentStageId, activeRunId, activeBinding, timeline.entries, activeSession, timeline.hasOlder,
    historyBySession, expandedFolds, routeLinks.hiddenBySession, routeLinks.commentBySeqBySession, loadingEarlier, available, canChat, loadEarlier, loadHistory,
  ]);

  const retry = useCallback(() => { retryRef.current?.(); }, []);

  const ensureStageLoaded = useCallback((stageId: string, options?: { expand?: boolean }) => {
    if (options?.expand) {
      setExpandedFolds((cur) => (cur.has(stageId) ? cur : new Set(cur).add(stageId)));
    }
    const stageRuns = runs.filter((run) => run.taskStageId === stageId);
    if (stageRuns.length === 0) return;
    const primary = (stageId === currentStageId && activeRunId ? stageRuns.find((r) => r.id === activeRunId) : null)
      ?? stageRuns.slice().sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0) || a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id)).at(-1)
      ?? null;
    const binding = primary ? runBinding(primary) : null;
    if (!primary || !binding) return;
    if (activeBinding && sessionKey(binding) === sessionKey(activeBinding) && canChat) return;
    const existing = historyRef.current[sessionKey(binding)];
    if (!existing || (!existing.loaded && !existing.loading)) void loadHistory(primary, binding, "tail");
  }, [runs, currentStageId, activeRunId, activeBinding, canChat, loadHistory]);

  const controller = {
    interactive,
    chatRoute: Boolean(canSend && !fatal && (available === true || established)),
    chatConnecting: Boolean(canSend && !fatal && !established && available === null && !activeRun?.paseoUnreachableAt),
    streamStatus,
    streamUnavailableReason: unavailableReason,
    activeRunId,
    activeItems,
    localItems: visibleLocalItems,
    linkedCommentIds: routeLinks.linkedCommentIds,
    pairedCommentIds: routeLinks.pairedCommentIds,
    commentTargetRunIds: routeLinks.commentTargetRunIds,
    reconciledReceipts,
    recordUnknownSubmission,
    unknownItems,
    reconciling,
    closed,
    resetReason: timeline.resetReason,
    gap: gapNotice,
    hasOlder: timeline.hasOlder && available === true,
    loadingEarlier,
    loadEarlier: () => { void loadEarlier(); },
    reconcile: (item: SheetLocalItem) => { void reconcile(item); },
    sendChat,
    retry,
    ensureStageLoaded,
    folds,
  };
  return controller;
}
