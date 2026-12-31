import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStatus, WorkflowState } from "@shared/vocab";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { message } from "@/lib/messages";
import type { DetailPayload } from "@/views/detail/types";

export const WATCH_PINS_STORAGE_KEY = "folio.watch-pins.v1";
export const MAX_WATCH_PINS = 2;

export type WatchPinRecord = {
  taskId: string;
  pinnedAt: string;
};

export type ResolvedWatchPin = {
  taskId: string;
  title: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  stageName: string | null;
  inboxReason: InboxItemDto["reason"] | null;
};

export function sanitizeWatchPins(raw: unknown): WatchPinRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WatchPinRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as { taskId?: unknown; pinnedAt?: unknown };
    if (typeof record.taskId !== "string") continue;
    const taskId = record.taskId.trim();
    if (!taskId || seen.has(taskId)) continue;
    seen.add(taskId);
    const pinnedAt = typeof record.pinnedAt === "string" && record.pinnedAt.trim()
      ? record.pinnedAt.trim()
      : new Date().toISOString();
    out.push({ taskId, pinnedAt });
    if (out.length >= MAX_WATCH_PINS) break;
  }
  return out;
}

export function readWatchPins(): WatchPinRecord[] {
  try {
    const raw = window.localStorage.getItem(WATCH_PINS_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeWatchPins(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeWatchPins(pins: readonly WatchPinRecord[]): void {
  try {
    const clean = sanitizeWatchPins(pins);
    window.localStorage.setItem(WATCH_PINS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Silent fallback in private browsing / quota errors.
  }
}

export function useWatchPins() {
  const [pins, setPins] = useState<WatchPinRecord[]>(() => readWatchPins());
  const pinsRef = useRef(pins);
  pinsRef.current = pins;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== WATCH_PINS_STORAGE_KEY) return;
      const next = readWatchPins();
      pinsRef.current = next;
      setPins(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const isPinned = useCallback(
    (taskId: string) => pins.some((pin) => pin.taskId === taskId),
    [pins],
  );

  const unpin = useCallback((taskId: string) => {
    const current = pinsRef.current;
    const next = current.filter((pin) => pin.taskId !== taskId);
    if (next.length === current.length) return;
    pinsRef.current = next;
    writeWatchPins(next);
    setPins(next);
  }, []);

  const togglePin = useCallback((taskId: string): boolean => {
    const trimmed = taskId.trim();
    if (!trimmed) return false;
    const current = pinsRef.current;
    if (current.some((pin) => pin.taskId === trimmed)) {
      const next = current.filter((pin) => pin.taskId !== trimmed);
      pinsRef.current = next;
      writeWatchPins(next);
      setPins(next);
      return false;
    }
    if (current.length >= MAX_WATCH_PINS) {
      notify(message("watchPinLimitReached"));
      return false;
    }
    const next = [...current, { taskId: trimmed, pinnedAt: new Date().toISOString() }];
    pinsRef.current = next;
    writeWatchPins(next);
    setPins(next);
    return true;
  }, []);

  return {
    pins,
    isPinned,
    togglePin,
    unpin,
  };
}

export type WatchPinsModel = ReturnType<typeof useWatchPins>;

export function useResolvedWatchPins({
  pins,
  inbox,
  activeTasks,
  activeTasksLoaded,
  activeTasksGen,
  currentTaskId,
  enabled,
  onPrune,
  onExpired,
}: {
  pins: readonly WatchPinRecord[];
  inbox: readonly InboxItemDto[];
  activeTasks: readonly TaskDto[];
  activeTasksLoaded: boolean;
  activeTasksGen: number;
  currentTaskId: string | null;
  enabled: boolean;
  onPrune: (taskId: string) => void;
  onExpired: () => void;
}): ResolvedWatchPin[] {
  const [fallbackById, setFallbackById] = useState<Record<string, ResolvedWatchPin>>({});
  // A12: Per-mount & per-activeTasks-generation cap: each missing pinId fetched at most once per generation.
  const fetchedGenRef = useRef<Map<string, number>>(new Map());

  const inboxById = useMemo(() => new Map(inbox.map((item) => [item.taskId, item])), [inbox]);
  const activeById = useMemo(() => new Map(activeTasks.map((task) => [task.id, task])), [activeTasks]);

  // Identify missing pins (not in inbox and not in activeTasks) after activeTasks loaded.
  const missingPinIds = useMemo(() => {
    if (!enabled || !activeTasksLoaded) return [];
    const out: string[] = [];
    for (const pin of pins) {
      if (pin.taskId === currentTaskId) continue;
      if (inboxById.has(pin.taskId) || activeById.has(pin.taskId)) continue;
      out.push(pin.taskId);
    }
    return out;
  }, [enabled, activeTasksLoaded, pins, currentTaskId, inboxById, activeById]);

  useEffect(() => {
    if (!enabled || !activeTasksLoaded || missingPinIds.length === 0) return;
    const toFetch = missingPinIds.filter((id) => fetchedGenRef.current.get(id) !== activeTasksGen);
    if (toFetch.length === 0) return;

    const controller = new AbortController();
    for (const pinId of toFetch.slice(0, MAX_WATCH_PINS)) {
      fetchedGenRef.current.set(pinId, activeTasksGen);
      void api
        .request<DetailPayload>(`/api/tasks/${encodeURIComponent(pinId)}`, { signal: controller.signal })
        .then((payload) => {
          if (controller.signal.aborted) return;
          const task = payload?.task;
          if (!task || task.status === "done" || task.status === "closed" || task.workflowState === "completed" || task.workflowState === "closed") {
            onPrune(pinId);
            setFallbackById((current) => {
              if (!(pinId in current)) return current;
              const next = { ...current };
              delete next[pinId];
              return next;
            });
            return;
          }
          const stageName = payload.stages.find((stage) => stage.id === task.currentStageId)?.name ?? task.currentStageName ?? null;
          setFallbackById((current) => ({
            ...current,
            [pinId]: {
              taskId: task.id,
              title: task.title,
              status: task.status,
              workflowState: task.workflowState,
              stageName,
              inboxReason: null,
            },
          }));
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof ApiError) {
            if (err.status === 401) {
              onExpired();
              return;
            }
            if (err.status === 404) {
              onPrune(pinId);
            }
          }
          // Network or other errors: conservatively retain pin in storage.
        });
    }

    return () => {
      controller.abort();
    };
  }, [enabled, activeTasksLoaded, activeTasksGen, missingPinIds, onPrune, onExpired]);

  return useMemo(() => {
    if (!enabled) return [];
    const resolved: ResolvedWatchPin[] = [];
    for (const pin of pins) {
      if (pin.taskId === currentTaskId) continue;
      const inboxItem = inboxById.get(pin.taskId);
      const task = activeById.get(pin.taskId);
      if (task) {
        if (task.status === "done" || task.status === "closed") continue;
        resolved.push({
          taskId: task.id,
          title: task.title,
          status: task.status,
          workflowState: task.workflowState,
          stageName: task.currentStageName ?? inboxItem?.stageName ?? null,
          inboxReason: inboxItem?.reason ?? null,
        });
        continue;
      }
      if (inboxItem) {
        if (inboxItem.status === "done" || inboxItem.status === "closed") continue;
        resolved.push({
          taskId: inboxItem.taskId,
          title: inboxItem.title,
          status: inboxItem.status,
          workflowState: inboxItem.workflowState,
          stageName: inboxItem.stageName ?? null,
          inboxReason: inboxItem.reason,
        });
        continue;
      }
      const fallback = fallbackById[pin.taskId];
      if (fallback && fallback.status !== "done" && fallback.status !== "closed") {
        resolved.push(fallback);
      }
    }
    return resolved.slice(0, MAX_WATCH_PINS);
  }, [enabled, pins, currentTaskId, inboxById, activeById, fallbackById]);
}
