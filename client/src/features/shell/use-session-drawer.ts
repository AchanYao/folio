import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { notify } from "@/components/ui/feedback";
import { ApiError } from "@/lib/api";
import { matchWorkspaceByCwd, type ProjectedFreeSession } from "@/lib/free-sessions";
import { errorText } from "@/lib/labels";
import { message } from "@/lib/messages";
import { isEditableTarget } from "@/lib/shortcuts";
import { fetchHostWorkspaces } from "@/features/workspace-controls/api";

export function isInsideSessionDrawer(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".session-drawer"));
}

export type SessionDrawerController = {
  open: boolean;
  includeResumable: boolean;
  setIncludeResumable: (next: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
  openDrawer: () => void;
  closeDrawer: (restoreFocus?: boolean) => void;
  toggleDrawer: () => void;
  handleEscape: (target: EventTarget | null) => boolean;
  openFreeSession: (session: ProjectedFreeSession) => void;
};

export function useSessionDrawer({
  open,
  setOpen,
  includeResumable,
  setIncludeResumable,
  leaveGuard,
  navigateWorkspace,
  clearInbox,
  clearBoardReview,
  closeSearch,
  onExpired,
  onGoHosts,
  routeKey,
}: {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  includeResumable: boolean;
  setIncludeResumable: Dispatch<SetStateAction<boolean>>;
  leaveGuard: MutableRefObject<(action: () => void) => void>;
  navigateWorkspace: (connectionId: string, workspaceId: string, agentId?: string | null, historyMode?: "push" | "replace") => void;
  clearInbox: () => void;
  clearBoardReview: () => void;
  closeSearch: () => void;
  onExpired: () => void;
  onGoHosts: () => void;
  routeKey: string;
}): SessionDrawerController {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const resolveSeqRef = useRef(0);

  const restoreTriggerFocus = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger?.isConnected) {
      trigger.focus();
      return;
    }
    document.querySelector<HTMLElement>(".hz-sessions-trigger")?.focus();
  }, []);

  const openDrawer = useCallback(() => {
    setOpen(true);
  }, [setOpen]);

  const closeDrawer = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      queueMicrotask(restoreTriggerFocus);
    }
  }, [setOpen, restoreTriggerFocus]);

  const toggleDrawer = useCallback(() => {
    setOpen((current) => {
      if (current) {
        queueMicrotask(restoreTriggerFocus);
      }
      return !current;
    });
  }, [setOpen, restoreTriggerFocus]);

  // Close the drawer cleanly whenever the active route changes.
  const prevRouteRef = useRef(routeKey);
  useEffect(() => {
    if (prevRouteRef.current !== routeKey) {
      prevRouteRef.current = routeKey;
      setOpen(false);
    }
  }, [routeKey, setOpen]);

  const handleEscape = useCallback((target: EventTarget | null): boolean => {
    if (!openRef.current) return false;
    if (typeof document !== "undefined" && document.querySelector(".hz-popover")) return false;
    if (isEditableTarget(target) && !isInsideSessionDrawer(target)) return false;
    closeDrawer(true);
    return true;
  }, [closeDrawer]);

  const openFreeSession = useCallback((session: ProjectedFreeSession) => {
    setOpen(false);
    closeSearch();

    const finishOpen = (workspaceId: string) => {
      clearInbox();
      clearBoardReview();
      navigateWorkspace(session.connectionId, workspaceId, session.id, "push");
    };

    leaveGuard.current(() => {
      const seq = ++resolveSeqRef.current;
      if (session.workspaceId) {
        finishOpen(session.workspaceId);
        return;
      }
      void fetchHostWorkspaces(session.connectionId, undefined, 100)
        .then((res) => {
          if (seq !== resolveSeqRef.current) return;
          const matched = matchWorkspaceByCwd(res.workspaces ?? [], session.cwd);
          if (matched) {
            finishOpen(matched.id);
            return;
          }
          notify(message("freeSessionWorkspaceMissing", session.title), {
            label: message("freeSessionManageHosts"),
            onClick: onGoHosts,
          });
        })
        .catch((err: unknown) => {
          if (seq !== resolveSeqRef.current) return;
          if (err instanceof ApiError && err.status === 401) {
            onExpired();
            return;
          }
          notify(err instanceof ApiError ? err.displayText : errorText(err), {
            label: message("freeSessionManageHosts"),
            onClick: onGoHosts,
          });
        });
    });
  }, [setOpen, leaveGuard, navigateWorkspace, clearInbox, clearBoardReview, closeSearch, onExpired, onGoHosts]);

  return {
    open,
    includeResumable,
    setIncludeResumable,
    triggerRef,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    handleEscape,
    openFreeSession,
  };
}
