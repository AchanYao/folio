import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type SheetLens = "chat" | "hybrid" | "workflow";

export const SHEET_LENS_OPTIONS: readonly SheetLens[] = ["chat", "hybrid", "workflow"];
export const DEFAULT_SHEET_LENS: SheetLens = "chat";
export const SHEET_LENS_STORAGE_KEY = "folio.sheet-lens";

export function isSheetLens(value: unknown): value is SheetLens {
  return value === "chat" || value === "hybrid" || value === "workflow";
}

export function readStoredSheetLens(): SheetLens {
  try {
    const raw = window.localStorage.getItem(SHEET_LENS_STORAGE_KEY);
    return isSheetLens(raw) ? raw : DEFAULT_SHEET_LENS;
  } catch {
    return DEFAULT_SHEET_LENS;
  }
}

export function writeStoredSheetLens(lens: SheetLens): void {
  try {
    window.localStorage.setItem(SHEET_LENS_STORAGE_KEY, lens);
  } catch {
    // Ignore storage write errors (private mode / quota / locked storage).
  }
}

type SheetLensContextValue = {
  lens: SheetLens;
  setLens: (next: SheetLens) => void;
};

const SheetLensContext = createContext<SheetLensContextValue | null>(null);

function useLocalSheetLensState(active: boolean): SheetLensContextValue {
  const [lens, setLensState] = useState<SheetLens>(() => readStoredSheetLens());

  const setLens = useCallback((next: SheetLens) => {
    if (!isSheetLens(next)) return;
    setLensState(next);
    writeStoredSheetLens(next);
  }, []);

  useEffect(() => {
    if (!active) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== SHEET_LENS_STORAGE_KEY) return;
      setLensState(isSheetLens(event.newValue) ? event.newValue : DEFAULT_SHEET_LENS);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [active]);

  return useMemo(() => ({ lens, setLens }), [lens, setLens]);
}

export function SheetLensProvider({ children }: { children: ReactNode }) {
  const value = useLocalSheetLensState(true);
  return createElement(SheetLensContext.Provider, { value }, children);
}

export function useSheetLens(): SheetLensContextValue {
  const ctx = useContext(SheetLensContext);
  const fallback = useLocalSheetLensState(ctx === null);
  return ctx ?? fallback;
}
