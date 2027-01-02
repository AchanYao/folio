import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHORD_TIMEOUT_MS,
  SINGLE_KEY_STORAGE_KEY,
  detectPlatform,
  hasModalDialog,
  hasUnexpectedAltGraph,
  isComposingEvent,
  isEditableTarget,
  isPlainModifierFree,
  isSearchModShortcut,
  isSelfBootstrapModShortcut,
  isSessionDrawerModShortcut,
  isShortcutsDialogTopModal,
  readSingleKeyEnabled,
  writeSingleKeyEnabled,
  type ShortcutPlatform,
} from "@/lib/shortcuts";

export type ShortcutActions = {
  pathname: string;
  shortcutsOpen: boolean;
  onToggleShortcutsDialog: () => void;
  onFocusSearch: (selectAll: boolean) => void;
  onHandleSearchEscape?: () => boolean;
  onToggleSessionDrawer?: () => void;
  onHandleSessionDrawerEscape?: (target: EventTarget | null) => boolean;
  onToggleSelfBootstrap?: () => void;
  onHandleSelfBootstrapEscape?: (target: EventTarget | null) => boolean;
  canCreateTask: boolean;
  onNewTask: () => void;
  onGoOverview: () => void;
  onGoTasks: () => void;
  onGoSettings: () => void;
  canToggleBoardMode: boolean;
  onToggleBoardMode: () => void;
  canQueueNext: boolean;
  canQueuePrevious: boolean;
  onQueueNext: () => void;
  onQueuePrevious: () => void;
  canFocusComment: boolean;
  onFocusComment: () => boolean;
  canCloseInbox: boolean;
  onCloseInbox: () => void;
};

export type ShortcutsController = {
  platform: ShortcutPlatform;
  singleKeyEnabled: boolean;
  setSingleKeyEnabled: (enabled: boolean) => void;
};

export function useShortcuts(actions: ShortcutActions): ShortcutsController {
  const [platform] = useState<ShortcutPlatform>(() => detectPlatform());
  const [singleKeyEnabled, setSingleKeyState] = useState<boolean>(() => readSingleKeyEnabled());
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const singleKeyRef = useRef(singleKeyEnabled);
  singleKeyRef.current = singleKeyEnabled;
  const gPendingRef = useRef(false);
  const gTimerRef = useRef<number | null>(null);

  const clearChord = useCallback(() => {
    gPendingRef.current = false;
    if (gTimerRef.current !== null) {
      window.clearTimeout(gTimerRef.current);
      gTimerRef.current = null;
    }
  }, []);

  const setSingleKeyEnabled = useCallback((enabled: boolean) => {
    setSingleKeyState(enabled);
    singleKeyRef.current = enabled;
    writeSingleKeyEnabled(enabled);
    if (!enabled) clearChord();
  }, [clearChord]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== SINGLE_KEY_STORAGE_KEY) return;
      const next = readSingleKeyEnabled();
      setSingleKeyState(next);
      singleKeyRef.current = next;
      if (!next) clearChord();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [clearChord]);

  useEffect(() => {
    clearChord();
  }, [actions.pathname, actions.shortcutsOpen, clearChord]);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (isEditableTarget(event.target)) clearChord();
    };
    const onVisibility = () => {
      if (document.hidden) clearChord();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingEvent(event) || event.repeat || hasUnexpectedAltGraph(event) || event.key === "Dead") {
        return;
      }
      const current = actionsRef.current;
      const modalOpen = hasModalDialog();
      const editable = isEditableTarget(event.target);

      // Platform primary search shortcut: always active outside modal dialogs, even inside inputs.
      if (isSearchModShortcut(event, platform)) {
        if (modalOpen && !document.querySelector(".cmd-modal")) return;
        clearChord();
        event.preventDefault();
        current.onFocusSearch(true);
        return;
      }

      // When a modal/lightbox is open, silence all background shortcuts;
      // only `?` can close ShortcutsDialog when it is itself the top modal.
      if (modalOpen) {
        clearChord();
        if (
          event.key === "?"
          && isPlainModifierFree(event)
          && !editable
          && singleKeyRef.current
          && current.shortcutsOpen
          && isShortcutsDialogTopModal()
        ) {
          event.preventDefault();
          current.onToggleShortcutsDialog();
        }
        return;
      }

      // Layer 5: Global search Escape MUST run before Layer 5.5 (SessionDrawer), Layer 6 (`G` chord), and Layer 8 (inbox split panel).
      if (event.key === "Escape" && current.onHandleSearchEscape?.()) {
        event.preventDefault();
        return;
      }

      // Site-wide session drawer toggle (Cmd+B / Ctrl+B): always active outside modal dialogs, regardless of single-key toggle.
      if (isSessionDrawerModShortcut(event, platform) && current.onToggleSessionDrawer) {
        clearChord();
        event.preventDefault();
        current.onToggleSessionDrawer();
        return;
      }

      // Layer 5.5: Session drawer Escape — after GlobalSearch/Horizon popovers, before SelfBootstrapSlip/G-chord/Inbox.
      if (event.key === "Escape" && current.onHandleSessionDrawerEscape?.(event.target)) {
        clearChord();
        event.preventDefault();
        return;
      }

      // Self-bootstrap slip toggle (Cmd+. / Ctrl+.) stays active regardless of single-key toggle.
      if (!editable && isSelfBootstrapModShortcut(event, platform) && current.onToggleSelfBootstrap) {
        clearChord();
        event.preventDefault();
        current.onToggleSelfBootstrap();
        return;
      }

      // Self-bootstrap slip Escape: after Layer 5 Search Escape, before Layer 6 G-chord & Layer 8 Inbox.
      if (event.key === "Escape" && current.onHandleSelfBootstrapEscape?.(event.target)) {
        clearChord();
        event.preventDefault();
        return;
      }

      // Layer 6 / chord state machine: handle pending `G` chord before ANY single-key shortcut (including `?`).
      if (gPendingRef.current) {
        clearChord();
        if (editable) return;
        if (event.key === "Escape") {
          event.preventDefault();
          return;
        }
        if (isPlainModifierFree(event) && !event.shiftKey) {
          const key = event.key.toLowerCase();
          if (key === "o") {
            event.preventDefault();
            current.onGoOverview();
            return;
          }
          if (key === "t") {
            event.preventDefault();
            current.onGoTasks();
            return;
          }
          if (key === "s") {
            event.preventDefault();
            current.onGoSettings();
            return;
          }
        }
        // Any unmatched second key cancels the chord without re-dispatching as a single key.
        return;
      }

      // Layer 8 Escape: close the inbox split panel when nothing higher consumed Escape and focus is non-editable.
      if (event.key === "Escape") {
        if (!editable && current.canCloseInbox) {
          event.preventDefault();
          current.onCloseInbox();
        }
        return;
      }

      if (editable || !singleKeyRef.current || !isPlainModifierFree(event)) {
        return;
      }

      // Help dialog open `?` (closing when already open is handled in the modalOpen branch above).
      if (event.key === "?") {
        event.preventDefault();
        current.onToggleShortcutsDialog();
        return;
      }

      // `/` matches by event.key without excluding shiftKey (supports non-US layouts).
      if (event.key === "/") {
        event.preventDefault();
        current.onFocusSearch(false);
        return;
      }

      if (event.shiftKey) return;
      const key = event.key.toLowerCase();

      if (key === "g") {
        event.preventDefault();
        gPendingRef.current = true;
        gTimerRef.current = window.setTimeout(clearChord, CHORD_TIMEOUT_MS);
        return;
      }
      if (key === "c") {
        if (!current.canCreateTask) return;
        event.preventDefault();
        current.onNewTask();
        return;
      }
      if (key === "v") {
        if (!current.canToggleBoardMode) return;
        event.preventDefault();
        current.onToggleBoardMode();
        return;
      }
      if (key === "j") {
        if (!current.canQueueNext) return;
        event.preventDefault();
        current.onQueueNext();
        return;
      }
      if (key === "k") {
        if (!current.canQueuePrevious) return;
        event.preventDefault();
        current.onQueuePrevious();
        return;
      }
      if (key === "r") {
        if (!current.canFocusComment) return;
        if (current.onFocusComment()) event.preventDefault();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", clearChord, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("compositionstart", clearChord, true);
    window.addEventListener("blur", clearChord);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearChord();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", clearChord, true);
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("compositionstart", clearChord, true);
      window.removeEventListener("blur", clearChord);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [platform, clearChord]);

  return { platform, singleKeyEnabled, setSingleKeyEnabled };
}
