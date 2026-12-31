import { useCallback, useEffect, useState } from "react";
import { inboxSelectionFromSearch } from "@/lib/page-route";

export type DeckMode = "tide" | "factory";
export type FactoryGroupBy = "host" | "project";

export const DECK_MODE_STORAGE_KEY = "folio.deck-mode.v1";
export const FACTORY_GROUP_STORAGE_KEY = "folio.factory-group.v1";

export function hasInboxDeepLink(locationSearch: string): boolean {
  const selection = inboxSelectionFromSearch(locationSearch);
  return selection.taskId !== null || selection.done;
}

export function readStoredDeckMode(): DeckMode {
  try {
    const raw = window.localStorage.getItem(DECK_MODE_STORAGE_KEY);
    return raw === "factory" ? "factory" : "tide";
  } catch {
    return "tide";
  }
}

export function writeStoredDeckMode(mode: DeckMode): void {
  try {
    window.localStorage.setItem(DECK_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function readStoredFactoryGroup(): FactoryGroupBy {
  try {
    const raw = window.localStorage.getItem(FACTORY_GROUP_STORAGE_KEY);
    return raw === "project" ? "project" : "host";
  } catch {
    return "host";
  }
}

export function writeStoredFactoryGroup(group: FactoryGroupBy): void {
  try {
    window.localStorage.setItem(FACTORY_GROUP_STORAGE_KEY, group);
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export function useDeckMode(locationSearch: string) {
  const deepLinkActive = hasInboxDeepLink(locationSearch);
  const [storedMode, setStoredMode] = useState<DeckMode>(() => {
    if (deepLinkActive) {
      writeStoredDeckMode("tide");
      return "tide";
    }
    return readStoredDeckMode();
  });
  const [groupBy, setGroupByState] = useState<FactoryGroupBy>(() => readStoredFactoryGroup());

  // A9: Canonical ?inbox= / ?inboxDone=1 deep links always outrank stored factory preference.
  useEffect(() => {
    if (!deepLinkActive) return;
    setStoredMode("tide");
    writeStoredDeckMode("tide");
  }, [deepLinkActive, locationSearch]);

  const setDeckMode = useCallback((next: DeckMode) => {
    setStoredMode(next);
    writeStoredDeckMode(next);
  }, []);

  const setFactoryGroup = useCallback((next: FactoryGroupBy) => {
    setGroupByState(next);
    writeStoredFactoryGroup(next);
  }, []);

  const mode: DeckMode = deepLinkActive ? "tide" : storedMode;

  return {
    mode,
    groupBy,
    setDeckMode,
    setFactoryGroup,
  };
}
