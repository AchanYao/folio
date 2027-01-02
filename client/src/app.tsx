import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { TokenDto } from "@shared/dto/common";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { notify, ResourceError } from "@/components/ui/feedback";
import { AppShell } from "@/features/shell/app-shell";
import { GlobalSearch, useGlobalSearch, type GlobalSearchCommand } from "@/features/shell/global-search";
import { SessionDrawer, SESSION_DRAWER_ID } from "@/features/shell/session-drawer";
import { useSessionDrawer } from "@/features/shell/use-session-drawer";
import { isInsideBootstrapSlip, SelfBootstrapSlip } from "@/features/self-bootstrap/self-bootstrap-slip";
import { useSelfBootstrap } from "@/features/self-bootstrap/use-self-bootstrap";
import { isEditableTarget } from "@/lib/shortcuts";
import { SessionGate, type DeskSession } from "@/features/shell/session-gate";
import { ShortcutsDialog } from "@/features/shell/shortcuts-dialog";
import { usePageRoute } from "@/features/shell/use-page-route";
import { useShortcuts } from "@/features/shell/use-shortcuts";
import { useBoardReview } from "@/features/board/use-board-review";
import { useBoardTasks } from "@/features/board/use-board-tasks";
import { useFreeSessionArchive } from "@/features/board/use-free-session-archive";
import { CreateDialog } from "@/features/create/create-dialog";
import { useDeckMode, type DeckMode } from "@/features/factory-canvas/deck-mode";
import { OverviewWorkspace } from "@/features/overview/overview-workspace";
import { useInboxWorkspace } from "@/features/overview/use-inbox-workspace";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import { useResolvedWatchPins, useWatchPins } from "@/features/side-chat/watch-pins-store";
import { sortInbox } from "@/lib/inbox-session";
import { ApiError, api } from "@/lib/api";
import { isDispatchConfig } from "@/lib/dispatch-settings";
import { hasAttentionFreeSession } from "@/lib/free-sessions";
import { isFreeSessionSettings } from "@/lib/free-session-settings";
import { errorText } from "@/lib/labels";
import { message, type DisplayText } from "@/lib/messages";
import { LanguageProvider, useTranslator } from "@/lib/language";
import { isSharePath, templatesTabFromSearch, workspaceAgentFromSearch, type View } from "@/lib/page-route";
import { PromptTemplates } from "@/features/prompt-templates/prompt-templates";
import { notifyStageTimeouts } from "@/lib/notifications";
import { useFirstRunGuide } from "@/lib/onboarding";
import { SheetLensProvider } from "@/lib/sheet-lens";
import { ThemeProvider } from "@/lib/theme";
import { useMinWidth } from "@/lib/use-min-width";
import { useResource } from "@/lib/use-resource";
import { useTaskEvents, type TaskEventSignal } from "@/lib/use-task-events";
import { useDocumentVisible } from "@/lib/use-visibility";
import { ShareLanding, SharePage } from "@/views/share-page";
import { shareTokenFromHash } from "@/lib/share-link";
import { Agents } from "./views/agents";
import { Board } from "./views/board";
import { TaskDetail } from "./views/detail";
import { Events } from "./views/events";
import { Insights } from "./views/insights";
import { ModelSwitch } from "./views/model-switch";
import { Roles } from "./views/roles";
import { Schedules } from "./views/schedules";
import { Settings } from "./views/settings";
import { Templates } from "./views/templates";
import { WorkspaceSheetView } from "./views/workspace/workspace-sheet";

export function App() {
  return <LanguageProvider><ThemeProvider><SheetLensProvider><AppRoot /></SheetLensProvider></ThemeProvider></LanguageProvider>;
}

function AppRoot() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const sync = () => {
      setPathname(window.location.pathname);
      setHash(window.location.hash);
    };
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, []);
  if (isSharePath(pathname) && shareTokenFromHash(hash).trim().length > 0) return <SharePage />;
  return <SessionGate Desk={Desk} />;
}

function Desk({ meta, authRequired, humanName, onHumanName, onExpired, onboarding, onFinishOnboarding }: DeskSession) {
  const t = useTranslator();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const leaveGuard = useRef<(action: () => void) => void>((action) => action());
  const focusCommentRef = useRef<(() => void) | null>(null);
  const bindLeaveGuard = useCallback((guard: (action: () => void) => void) => {
    leaveGuard.current = guard;
  }, []);
  const bindFocusComment = useCallback((fn: (() => void) | null) => {
    focusCommentRef.current = fn;
  }, []);
  const shortcutsRestoreFocusRef = useRef<HTMLElement | null>(null);
  const closeSearchRef = useRef<() => void>(() => {});
  const finishOpenTaskRef = useRef<(id: string, trigger?: HTMLElement | null, options?: { keepReview?: boolean; pushState?: "board-review" }) => void>(() => {});
  const route = usePageRoute(contentRef);
  const { view, taskId, workspace, locationSearch, shareLanding, navigate, navigateWorkspace, writeInboxUrl, writeBoardTaskUrl, writeEventsTabUrl, writeTemplatesTabUrl } = route;
  const [revision, setRevision] = useState(0);
  const [showFreeSessions, setShowFreeSessions] = useState(false);
  const [dispatchEnabled, setDispatchEnabled] = useState(true);
  const [creating, setCreating] = useState<"project" | "task" | null>(null);
  const [createProjectId, setCreateProjectId] = useState("");
  const [activeTick, setActiveTick] = useState(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [editingProject, setEditingProject] = useState(false);
  const [detailNeedsFullConnections, setDetailNeedsFullConnections] = useState(false);
  const [sideChatNeedsAgents, setSideChatNeedsAgents] = useState(false);
  const [sessionDrawerOpen, setSessionDrawerOpen] = useState(false);
  const [includeResumableSessions, setIncludeResumableSessions] = useState(false);
  const searchModalState = useState(false);
  const [projectsTick, setProjectsTick] = useState(0);
  const [taskTypesTick, setTaskTypesTick] = useState(0);
  const [inboxTick, setInboxTick] = useState(0);
  const [connectionsTick, setConnectionsTick] = useState(0);
  const [boardTick, setBoardTick] = useState(0);
  const [detailTick, setDetailTick] = useState(0);
  const [taskEventNotice, setTaskEventNotice] = useState<TaskEventNotice | null>(null);
  const deck = useDeckMode(locationSearch);
  const watchPins = useWatchPins();
  const isDesktopViewport = useMinWidth(1024);
  const signedIn = humanName.length > 0;
  const visible = useDocumentVisible();
  const wasVisibleRef = useRef(visible);
  const lastVisibleRefreshRef = useRef(0);
  const lastLayer2ActiveTickRef = useRef(0);
  const layer2ActiveTimerRef = useRef<number | null>(null);
  const taskEventSeqRef = useRef(0);
  const viewRef = useRef(view);
  viewRef.current = view;
  const activeDetailTaskIdRef = useRef<string | null>(null);

  useEffect(() => () => {
    if (layer2ActiveTimerRef.current !== null) window.clearTimeout(layer2ActiveTimerRef.current);
  }, []);

  const handleTaskEvents = useCallback((events: TaskEventSignal[]) => {
    setProjectsTick((value) => value + 1);
    setInboxTick((value) => value + 1);
    // A10: On Layer 2 (not overview), throttle SSE-driven activeTasks refreshes to >=5s.
    if (viewRef.current === "overview") {
      setActiveTick((value) => value + 1);
    } else {
      const now = Date.now();
      const elapsed = now - lastLayer2ActiveTickRef.current;
      if (elapsed >= 5000) {
        lastLayer2ActiveTickRef.current = now;
        setActiveTick((value) => value + 1);
      } else if (layer2ActiveTimerRef.current === null) {
        layer2ActiveTimerRef.current = window.setTimeout(() => {
          layer2ActiveTimerRef.current = null;
          lastLayer2ActiveTickRef.current = Date.now();
          setActiveTick((value) => value + 1);
        }, 5000 - elapsed);
      }
    }
    const seq = ++taskEventSeqRef.current;
    const taskIds = events.map((event) => event.taskId).filter((id): id is string => Boolean(id));
    setTaskEventNotice({ seq, taskIds, wildcard: events.some((event) => !event.taskId) });
    const activeDetailId = activeDetailTaskIdRef.current;
    if (viewRef.current === "board" && !activeDetailId) {
      setBoardTick((value) => value + 1);
    }
    if (activeDetailId && events.some((event) => !event.taskId || event.taskId === activeDetailId)) {
      setDetailTick((value) => value + 1);
    }
  }, []);

  const sseStatus = useTaskEvents({ enabled: signedIn && visible, onEvents: handleTaskEvents });
  const sseLive = sseStatus === "live";

  useEffect(() => {
    const resumed = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!signedIn || !resumed) return;
    const now = Date.now();
    if (now - lastVisibleRefreshRef.current < 2000) return;
    lastVisibleRefreshRef.current = now;
    setProjectsTick((value) => value + 1);
    setTaskTypesTick((value) => value + 1);
    setInboxTick((value) => value + 1);
    setActiveTick((value) => value + 1);
    setConnectionsTick((value) => value + 1);
    setBoardTick((value) => value + 1);
    setDetailTick((value) => value + 1);
  }, [signedIn, visible]);

  const sharedPollMs: number | false = visible ? (sseLive ? 30_000 : 15_000) : false;
  const boardNeedsFreeSessions = view === "board" && !taskId && showFreeSessions;
  const factoryActive = view === "overview" && deck.mode === "factory";
  const isLayer2Paper = (view === "board" && Boolean(taskId)) || (view === "workspace" && Boolean(workspace));
  const isLayer2Desktop = isDesktopViewport && isLayer2Paper;
  const needsFullConnections = view === "agents" || view === "schedules" || detailNeedsFullConnections;
  const needsModelCatalog = creating !== null || (view === "overview" && editingProject)
    || view === "templates" || view === "modelSwitch" || view === "settings";
  // A10: Priority order: needsFullConnections > {overview | drawer | search | boardFree | factory | sideChat} > needsModelCatalog > default.
  const connectionsNeedAgents = view === "overview" || boardNeedsFreeSessions || factoryActive || (isLayer2Paper && sideChatNeedsAgents) || sessionDrawerOpen || searchModalState[0];
  const includeClosedAgents = includeResumableSessions && (view === "overview" || sessionDrawerOpen);
  const connectionsPath = needsFullConnections ? "/api/connections" : connectionsNeedAgents
    ? `/api/connections?includeClosedAgents=${includeClosedAgents ? "true" : "false"}${needsModelCatalog ? "" : "&includeModelCatalog=false"}`
    : needsModelCatalog ? "/api/connections?includeAgents=false" : "/api/connections?includeAgents=false&includeModelCatalog=false";
  // A10: Factory Canvas shares Overview 30s (NO 10s); Layer 2 Side Chat/Drawer/Search fetch once without periodic polling.
  const connectionsPollMs: number | false = !visible ? false : (view === "agents" || boardNeedsFreeSessions) ? 10_000 : view === "overview" ? 30_000 : false;
  const activeTasksEnabled = view === "overview" || sessionDrawerOpen || (isLayer2Paper && sideChatNeedsAgents) || (isLayer2Desktop && watchPins.pins.length > 0);
  const activeTasksLimit = (factoryActive || (isLayer2Paper && sideChatNeedsAgents) || (isLayer2Desktop && watchPins.pins.length > 0)) ? 100 : 20;
  const activeTasksPath = `/api/tasks?activeOnly=true&summary=true&limit=${activeTasksLimit}&sort=updated`;
  const activeTasksPollMs: number | false = view === "overview" ? sharedPollMs : false;

  const projectResource = useResource<ProjectDto>("/api/projects", "projects", revision + projectsTick, onExpired, true, sharedPollMs);
  const taskTypeResource = useResource<TaskTypeDto>("/api/task-types", "taskTypes", revision + taskTypesTick, onExpired, true, false);
  const inboxResource = useResource<InboxItemDto>("/api/inbox", "items", revision + inboxTick, onExpired, true, sharedPollMs);
  const activeTasksResource = useResource<TaskDto>(activeTasksPath, "tasks", revision + activeTick, onExpired, activeTasksEnabled, activeTasksPollMs);
  const connectionResource = useResource<ConnectionDto>(connectionsPath, "connections", revision + connectionsTick, onExpired, true, connectionsPollMs);
  const connectionResourceRef = useRef(connectionResource);
  connectionResourceRef.current = connectionResource;
  const needsFullConnectionsRef = useRef(needsFullConnections);
  needsFullConnectionsRef.current = needsFullConnections;
  const hostOrderLockRef = useRef(false);
  const [hostOrderPending, setHostOrderPending] = useState(false);
  const [hostOrderError, setHostOrderError] = useState<DisplayText | null>(null);
  const clearHostOrderError = useCallback(() => setHostOrderError(null), []);
  const reorderConnections = useCallback(async (nextIds: string[]): Promise<{ ok: true } | { ok: false; busy?: boolean; error?: DisplayText }> => {
    if (hostOrderLockRef.current) return { ok: false, busy: true };
    hostOrderLockRef.current = true;
    setHostOrderPending(true);
    setHostOrderError(null);
    const startReadSeq = connectionResourceRef.current.getReadSeq();
    try {
      const response = await api.request<{ connections: ConnectionDto[] }>("/api/connections/order", {
        method: "PUT",
        body: JSON.stringify({ connectionIds: nextIds }),
      });
      connectionResourceRef.current.applyMutation((current) => {
        const readAdvanced = connectionResourceRef.current.getReadSeq() > startReadSeq;
        if (readAdvanced) {
          const confirmedIds = new Set(response.connections.map((item) => item.id));
          const sameMembers = current.length === confirmedIds.size && current.every((item) => confirmedIds.has(item.id));
          // Keep the newer GET's membership intact (including an empty list) when hosts changed concurrently.
          if (!sameMembers) return current;
        }
        if (needsFullConnectionsRef.current) return response.connections;
        const existingById = new Map(current.map((item) => [item.id, item]));
        return response.connections.map((item) => existingById.get(item.id) ?? item);
      });
      setHostOrderError(null);
      notify(message("hostOrderSaved"));
      return { ok: true };
    } catch (err: unknown) {
      const text = errorText(err);
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return { ok: false, error: text };
      }
      setHostOrderError(text);
      connectionResourceRef.current.applyMutation((current) => current);
      if (viewRef.current !== "agents") notify(text);
      return { ok: false, error: text };
    } finally {
      hostOrderLockRef.current = false;
      setHostOrderPending(false);
    }
  }, [onExpired]);
  const tokenResource = useResource<TokenDto>("/api/tokens", "tokens", revision, onExpired, view === "agents", false);
  const { data: projects } = projectResource;
  const { data: taskTypes } = taskTypeResource;
  const { data: inbox } = inboxResource;
  const { data: activeTasks } = activeTasksResource;
  const { data: connections } = connectionResource;
  const { data: tokens } = tokenResource;
  const resolvedWatchPins = useResolvedWatchPins({
    pins: watchPins.pins,
    inbox,
    activeTasks,
    activeTasksLoaded: activeTasksResource.loaded,
    activeTasksGen: activeTasksResource.getReadSeq(),
    currentTaskId: view === "board" && taskId ? taskId : null,
    enabled: isLayer2Desktop,
    onPrune: watchPins.unpin,
    onExpired,
  });
  useEffect(() => {
    if (!signedIn) {
      setShowFreeSessions(false);
      return;
    }
    let stop = false;
    api.request<unknown>("/api/settings/free-sessions").then((next) => {
      if (!stop && isFreeSessionSettings(next)) setShowFreeSessions(next.showOnBoard);
    }).catch((err: unknown) => {
      if (!stop && err instanceof ApiError && err.status === 401) onExpired();
    });
    return () => { stop = true; };
  }, [signedIn, onExpired]);
  useEffect(() => {
    if (!signedIn) {
      setDispatchEnabled(true);
      return;
    }
    let stop = false;
    api.request<unknown>("/api/settings/dispatch").then((next) => {
      if (!stop && isDispatchConfig(next)) setDispatchEnabled(next.enabled);
    }).catch((err: unknown) => {
      if (!stop && err instanceof ApiError && err.status === 401) onExpired();
    });
    return () => { stop = true; };
  }, [signedIn, onExpired]);
  // Reuses the inbox poll; the seen key keeps reloads and other tabs quiet.
  useEffect(() => {
    void notifyStageTimeouts(inbox);
  }, [inbox]);
  const inboxWorkspace = useInboxWorkspace({
    view,
    locationSearch,
    inbox,
    inboxLoaded: inboxResource.loaded,
    contentRef,
    leaveGuard,
    writeInboxUrl,
    finishOpenTask: (id) => finishOpenTaskRef.current(id),
  });
  activeDetailTaskIdRef.current = view === "board"
    ? taskId
    : view === "overview"
      ? inboxWorkspace.inboxSession?.selectedId ?? null
      : null;
  const boardReview = useBoardReview({
    view,
    taskId,
    contentRef,
    leaveGuard,
    replaceTaskUrl: (nextId) => writeBoardTaskUrl(nextId, "replace"),
    openFirstTask: (nextId, trigger) => finishOpenTaskRef.current(nextId, trigger, { keepReview: true, pushState: "board-review" }),
    returnToBoardUrl: () => writeBoardTaskUrl(null, "replace"),
  });
  const selfBootstrap = useSelfBootstrap({
    view,
    routeKey: `${view}:${taskId ?? ""}:${workspace?.connectionId ?? ""}:${workspace?.workspaceId ?? ""}:${shareLanding ? "share" : ""}`,
    projects,
    dispatchEnabled,
    externalModalOpen: shareLanding || creating !== null || shortcutsOpen,
    onTaskCreated: () => setRevision((value) => value + 1),
    onOpenTask: (id) => finishOpenTaskRef.current(id),
  });
  const needsTemplates = creating !== null || view === "settings" || view === "workspace" || selfBootstrap.open
    || (view === "board" && Boolean(taskId)) || inboxWorkspace.inboxDetailOpen
    || (view === "overview" && (editingProject || projects.some((project) => project.defaultTemplateId)));
  const templateResource = useResource<WorkflowTemplateDto>("/api/templates", "templates", revision, onExpired, needsTemplates, false);
  const { data: templates } = templateResource;

  const handleDeckModeChange = useCallback((next: DeckMode) => {
    // INV-1: Unmount background split Inbox TaskDetail SSE before entering Factory Canvas.
    if (next === "factory" && inboxWorkspace.inboxPanelOpen) {
      leaveGuard.current(() => {
        inboxWorkspace.clearForTaskOpen();
        writeInboxUrl(null, "replace");
        deck.setDeckMode("factory");
      });
      return;
    }
    deck.setDeckMode(next);
  }, [inboxWorkspace, writeInboxUrl, deck]);

  function go(next: View, hash?: string) {
    if (next === "overview" && !hash && (inboxWorkspace.sessionRef.current || inboxWorkspace.caughtUp)) {
      inboxWorkspace.captureInboxScroll();
      leaveGuard.current(() => {
        inboxWorkspace.clearForTaskOpen();
        writeInboxUrl(null, "replace");
        closeSearchRef.current();
      });
      return;
    }
    leaveGuard.current(() => {
      inboxWorkspace.clearForTaskOpen();
      boardReview.clearForNavigation();
      navigate(next, null, hash);
      closeSearchRef.current();
      contentRef.current?.scrollTo({ top: 0 });
    });
  }

  const guide = useFirstRunGuide({
    finished: onboarding,
    projectsLoaded: projectResource.loaded,
    connectionsLoaded: connectionResource.loaded,
    projects,
    connections,
    view,
    onFinish: onFinishOnboarding,
    openTask: (id) => leaveGuard.current(() => {
      onFinishOnboarding("completed");
      finishOpenTaskRef.current(id);
    }),
    goAgents: () => go("agents"),
    goOverview: () => go("overview"),
  });
  const board = useBoardTasks({
    signedIn,
    onExpired,
    revision,
    setRevision,
    view,
    taskId,
    contentRef,
    searchRef,
    navigate,
    leaveGuard,
    closeSearch: () => closeSearchRef.current(),
    clearInbox: inboxWorkspace.clearForTaskOpen,
    clearBoardReview: boardReview.clearForNavigation,
    writeBoardTaskUrl,
    visible,
    sseLive,
    refreshTick: boardTick,
  });
  const archiveFreeSession = useFreeSessionArchive({
    applyMutation: connectionResource.applyMutation,
    onExpired,
  });
  const search = useGlobalSearch({
    signedIn, onExpired, view, taskId, query: board.query, setQuery: board.setQuery,
    debouncedQuery: board.debouncedQuery, clearQuery: board.clearQuery, searchRef,
    openSearchHit: board.openSearchHit, showOnBoard: board.showOnBoard, showSearchOnBoard: board.showSearchOnBoard,
    modalOpenState: searchModalState,
  });
  closeSearchRef.current = () => search.closeSearch();
  finishOpenTaskRef.current = board.finishOpenTask;
  const sessionDrawer = useSessionDrawer({
    open: sessionDrawerOpen, setOpen: setSessionDrawerOpen, includeResumable: includeResumableSessions,
    setIncludeResumable: setIncludeResumableSessions, leaveGuard, navigateWorkspace,
    clearInbox: inboxWorkspace.clearForTaskOpen, clearBoardReview: boardReview.clearForNavigation,
    closeSearch: search.closeSearch, onExpired, onGoHosts: () => go("agents"),
    routeKey: `${view}:${taskId ?? ""}:${workspace?.connectionId ?? ""}:${workspace?.workspaceId ?? ""}:${workspaceAgentFromSearch(locationSearch) ?? ""}`,
  });

  const toggleShortcutsDialog = (trigger?: HTMLElement | null) => {
    setShortcutsOpen((open) => {
      if (!open) {
        const candidate = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
        shortcutsRestoreFocusRef.current = candidate;
      }
      return !open;
    });
  };
  const inboxQueueActive = view === "overview" && inboxWorkspace.inboxPanelOpen && Boolean(inboxWorkspace.inboxSession?.selectedId);
  const inboxCanNext = inboxQueueActive && inboxWorkspace.selectedIndex >= 0 && inboxWorkspace.selectedIndex < (inboxWorkspace.inboxSession?.rows.length ?? 0) - 1;
  const inboxCanPrevious = inboxQueueActive && inboxWorkspace.selectedIndex > 0;
  const reviewCanNext = Boolean(boardReview.bridge?.canNext);
  const reviewCanPrevious = Boolean(boardReview.bridge?.canPrevious);

  const shortcuts = useShortcuts({
    pathname: `${view}:${taskId ?? ""}:${locationSearch}`,
    shortcutsOpen,
    onToggleShortcutsDialog: toggleShortcutsDialog,
    onFocusSearch: (selectAll) => search.openSearch(selectAll),
    onHandleSearchEscape: search.handleEscape,
    onToggleSessionDrawer: shareLanding ? undefined : sessionDrawer.toggleDrawer,
    onHandleSessionDrawerEscape: sessionDrawer.handleEscape,
    onToggleSelfBootstrap: shareLanding ? undefined : selfBootstrap.toggleSlip,
    onHandleSelfBootstrapEscape: (target) => {
      if (!selfBootstrap.visible || selfBootstrap.picking) return false;
      if (isEditableTarget(target) && !isInsideBootstrapSlip(target)) return false;
      selfBootstrap.closeSlip();
      return true;
    },
    canCreateTask: projects.length > 0,
    onNewTask: () => { setCreateProjectId(""); setCreating("task"); },
    onGoOverview: () => go("overview"),
    onGoTasks: board.showOnBoard,
    onGoSettings: () => go("settings"),
    canToggleBoardMode: view === "board" && !taskId && !boardReview.caughtUp,
    onToggleBoardMode: () => board.setMode((current) => current === "board" ? "list" : "board"),
    canQueueNext: inboxQueueActive ? inboxCanNext : reviewCanNext,
    canQueuePrevious: inboxQueueActive ? inboxCanPrevious : reviewCanPrevious,
    onQueueNext: () => {
      if (inboxQueueActive) inboxWorkspace.stepInbox(1);
      else boardReview.bridge?.onNext();
    },
    onQueuePrevious: () => {
      if (inboxQueueActive) inboxWorkspace.stepInbox(-1);
      else boardReview.bridge?.onPrevious();
    },
    canFocusComment: inboxQueueActive || (view === "board" && Boolean(taskId) && !boardReview.caughtUp),
    onFocusComment: () => {
      const focus = focusCommentRef.current;
      if (!focus) return false;
      focus();
      return true;
    },
    canCloseInbox: view === "overview" && inboxWorkspace.inboxPanelOpen,
    onCloseInbox: inboxWorkspace.closeInbox,
  });

  return (
    <AppShell
      demo={meta.demo}
      view={view}
      inboxCount={inbox.length}
      connections={connections}
      onGo={go}
      onOpenShare={() => leaveGuard.current(() => {
        inboxWorkspace.clearForTaskOpen();
        boardReview.clearForNavigation();
        closeSearchRef.current();
        navigate("share");
        contentRef.current?.scrollTo({ top: 0 });
      })}
      onShowTasks={board.showOnBoard}
      onOpenPending={() => {
        const ordered = sortInbox(inbox, "priority");
        const first = ordered[0];
        if (first) inboxWorkspace.openInboxTask(first.taskId, ordered);
      }}
      authRequired={authRequired}
      onExpired={onExpired}
      shortcutsOpen={shortcutsOpen}
      onOpenShortcuts={toggleShortcutsDialog}
      onOpenSelfBootstrap={shareLanding ? undefined : selfBootstrap.openSlip}
      bootstrapSlipOpen={selfBootstrap.visible && !selfBootstrap.picking}
      sessionDrawer={shareLanding ? undefined : { open: sessionDrawer.open, controlsId: SESSION_DRAWER_ID, hasAttention: hasAttentionFreeSession(connections), triggerRef: sessionDrawer.triggerRef, onToggle: sessionDrawer.toggleDrawer, onClose: () => sessionDrawer.closeDrawer(false) }}
      onOpenSearch={() => search.openSearch(false)}
      platform={shortcuts.platform}
      search={
        <GlobalSearch
          search={search} connections={connections} platform={shortcuts.platform} singleKeyEnabled={shortcuts.singleKeyEnabled}
          commands={shareLanding ? [] : ([
            { id: "session-drawer:toggle", label: t("shortcutsToggleSessionDrawer"), shortcut: shortcuts.platform === "apple" ? "⌘B" : "Ctrl B", onRun: sessionDrawer.toggleDrawer },
            { id: "self-bootstrap:open", label: t("bootstrapCommandLabel"), shortcut: shortcuts.platform === "apple" ? "⌘." : "Ctrl .", onRun: selfBootstrap.openSlip },
          ] satisfies GlobalSearchCommand[])}
          onOpenFreeSession={sessionDrawer.openFreeSession} onNavigate={(next) => go(next)}
        />
      }
      contentRef={contentRef}
      drawer={
        <SessionDrawer
          open={sessionDrawer.open} connections={connections} activeTasks={activeTasks} platform={shortcuts.platform}
          currentConnectionId={view === "workspace" ? workspace?.connectionId ?? null : null} currentAgentId={view === "workspace" ? workspaceAgentFromSearch(locationSearch) : null} currentTaskId={view === "board" ? taskId : null}
          includeResumable={includeResumableSessions} onIncludeResumableChange={setIncludeResumableSessions}
          onClose={sessionDrawer.closeDrawer} onOpenSession={sessionDrawer.openFreeSession} onOpenTask={board.openTask} onOpenSearch={() => search.openSearch(false)} onOpenAgents={() => go("agents")}
        />
      }
      extra={
        <>
          <CreateDialog
            kind={creating}
            platform={shortcuts.platform}
            projects={projects}
            taskTypes={taskTypes}
            defaultProjectId={view === "board" && board.projectId ? board.projectId : (createProjectId || projects.find((item) => item.isDefault)?.id || projects[0]?.id || "")}
            templates={templates}
            templateResource={templateResource}
            connections={connections}
            dispatchEnabled={dispatchEnabled}
            onClose={() => { setCreating(null); setCreateProjectId(""); }}
            onRefresh={() => setRevision((value) => value + 1)}
            onCreated={(created) => {
              if ("project" in created) {
                const { project } = created;
                projectResource.applyMutation((current) => [project, ...current.filter((item) => item.id !== project.id)]);
                notify(message("projectCreated"));
              } else {
                notify(message("taskCreated"));
                board.openTask(created.taskId);
              }
              setCreating(null);
              setCreateProjectId("");
              setRevision((value) => value + 1);
            }}
          />
          <ShortcutsDialog
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            platform={shortcuts.platform}
            singleKeyEnabled={shortcuts.singleKeyEnabled}
            onSingleKeyChange={shortcuts.setSingleKeyEnabled}
            onRestoreFocus={() => {
              const target = shortcutsRestoreFocusRef.current;
              shortcutsRestoreFocusRef.current = null;
              return target;
            }}
          />
          <SelfBootstrapSlip model={selfBootstrap} onOpenTask={board.openTask} />
        </>
      }
    >
      {shareLanding ? (
        <ShareLanding onBack={() => {
          leaveGuard.current(() => {
            navigate("overview");
            closeSearchRef.current();
            contentRef.current?.scrollTo({ top: 0 });
          });
        }} />
      ) : (
        <>
      <ResourceError label={t("project")} resource={projectResource} />
      <ResourceError label={t("hostConnections")} resource={connectionResource} />
      {view === "overview" ? <ResourceError label={t("backlog")} resource={inboxResource} /> : null}
      {view === "overview" && needsTemplates ? <ResourceError label={t("workflowTemplates")} resource={templateResource} /> : null}
      {view === "agents" ? <ResourceError label={t("tokens")} resource={tokenResource} /> : null}
      {view === "overview" ? (
        <OverviewWorkspace
          model={inboxWorkspace}
          inbox={inbox}
          activeTasks={activeTasks}
          projects={projects}
          taskTypes={taskTypes}
          templates={templates}
          templatesLoaded={templateResource.loaded}
          templateResource={templateResource}
          connections={connections}
          dispatchEnabled={dispatchEnabled}
          onboarding={guide.overview}
          onEditingChange={setEditingProject}
          onOpenTask={board.openTask}
          onOpenProject={board.openProjectOnBoard}
          onOpenStatus={board.openFilteredStatus}
          onOpenAgents={() => go("agents")}
          onOpenScheduling={() => go("settings", "#settings-scheduling")}
          onOpenSchedules={() => go("schedules")}
          onOpenDispatchSettings={() => go("settings", "#settings-dispatch")}
          onOpenTasks={board.showOnBoard}
          onOpenCreateTask={(projectId) => { setCreateProjectId(projectId ?? ""); setCreating("task"); }}
          onOpenWorkspace={(cid, wid, aid) => navigateWorkspace(cid, wid, aid ?? null, "push")}
          onOpenFreeSession={sessionDrawer.openFreeSession}
          includeResumableSessions={includeResumableSessions}
          onIncludeResumableSessionsChange={setIncludeResumableSessions}
          onNewProject={() => setCreating("project")}
          onProjectDeleted={(id) => { if (board.projectId === id) board.setProjectId(""); }}
          onChanged={() => setRevision((value) => value + 1)}
          revision={revision}
          authRequired={authRequired}
          demo={meta.demo}
          visible={visible}
          sseLive={sseLive}
          detailRefreshTick={detailTick}
          onNeedFullConnections={setDetailNeedsFullConnections}
          onBindLeaveGuard={bindLeaveGuard}
          onBindFocusComment={bindFocusComment}
          deckMode={deck.mode}
          factoryGroupBy={deck.groupBy}
          onDeckModeChange={handleDeckModeChange}
          onFactoryGroupByChange={deck.setFactoryGroup}
          watchPins={watchPins}
          taskEventNotice={taskEventNotice}
          onExpired={onExpired}
        />
      ) : null}
      {view === "board" && boardReview.caughtUp ? (
        <section className="inbox-done page-wrap" role="status">
          <h2>{t("boardReviewDoneTitle")}</h2>
          <p className="muted">{t("boardReviewDoneBody")}</p>
          <div className="detail-actions">
            <Button type="button" onClick={boardReview.returnToBoard}>{t("boardReviewReturnToBoard")}</Button>
          </div>
        </section>
      ) : null}
      {view === "board" && taskId && !boardReview.caughtUp ? (
        <TaskDetail
          key={boardReview.active ? "board-review" : taskId}
          taskId={taskId}
          projects={projects}
          taskTypes={taskTypes}
          connections={connections}
          dispatchEnabled={dispatchEnabled}
          templates={templates}
          templateResource={templateResource}
          revision={revision}
          visible={visible}
          sseLive={sseLive}
          refreshTick={detailTick}
          onNeedFullConnections={setDetailNeedsFullConnections}
          onChanged={() => setRevision((value) => value + 1)}
          onClose={boardReview.active ? boardReview.closeQueue : board.closeTask}
          onOpenTask={board.openTask}
          onOpenAgents={() => go("agents")}
          onOpenWorkspace={(cid, wid, aid) => navigateWorkspace(cid, wid, aid ?? null, "push")}
          authRequired={authRequired}
          demo={meta.demo}
          reviewQueue={boardReview.bridge}
          onBindLeaveGuard={bindLeaveGuard}
          onBindFocusComment={bindFocusComment}
          activeTasks={activeTasks}
          watchPins={watchPins}
          resolvedWatchPins={resolvedWatchPins}
          taskEventNotice={taskEventNotice}
          onSideChatOpenChange={setSideChatNeedsAgents}
          onExpired={onExpired}
        />
      ) : null}
      {view === "board" && !taskId && !boardReview.caughtUp ? (
        <Board
          tasks={board.visibleTasks}
          totalCount={board.totalCount}
          finishedTotal={board.finishedTotal}
          hasMore={board.hasMore}
          loadingMore={board.loadingMore}
          onLoadMore={() => { void board.loadMore(); }}
          projects={projects}
          taskTypes={taskTypes}
          connections={connections}
          showFreeSessions={showFreeSessions}
          projectId={board.projectId}
          status={board.status}
          taskTypeId={board.taskTypeId}
          priority={board.priority}
          onlyWaiting={board.onlyWaiting}
          onlyFinished={board.onlyFinished}
          inboxCount={inbox.length}
          query={board.query}
          mode={board.mode}
          sort={board.sort}
          activeId={taskId}
          phase={board.boardPhase}
          error={board.boardError}
          onProject={board.setProjectId}
          onStatus={board.onStatus}
          onTaskType={board.setTaskTypeId}
          onPriority={board.setPriority}
          onOnlyWaiting={board.setOnlyWaiting}
          onOnlyFinished={board.setOnlyFinished}
          onOpenInbox={board.openAttentionInbox}
          onMode={board.setMode}
          onSort={board.setSort}
          onFinishedHistory={board.showFinishedHistory}
          onOpenBacklogProject={board.openBacklogProject}
          onBacklogHistory={board.showBacklogHistory}
          onOpen={board.openTask}
          onOpenAwaiting={boardReview.openQueue}
          onClearQuery={board.clearQuery}
          onClearFilters={board.clearFilters}
          onRetry={() => board.setTaskReload((value) => value + 1)}
          onRetryConnections={() => connectionResource.retry()}
          onStartTask={board.startTaskFromBoard}
          onArchiveFreeSession={archiveFreeSession}
        />
      ) : null}
      {view === "workspace" && workspace ? (
        <WorkspaceSheetView
          key={`${workspace.connectionId}:${workspace.workspaceId}`}
          connectionId={workspace.connectionId}
          workspaceId={workspace.workspaceId}
          requestedAgentId={workspaceAgentFromSearch(locationSearch)}
          connections={connections}
          projects={projects}
          templates={templates}
          dispatchEnabled={dispatchEnabled}
          activeTasks={activeTasks}
          visible={visible}
          watchPins={watchPins}
          resolvedWatchPins={resolvedWatchPins}
          taskEventNotice={taskEventNotice}
          onSideChatOpenChange={setSideChatNeedsAgents}
          onTaskChanged={() => setRevision((value) => value + 1)}
          onExpired={onExpired}
          onBackToDeck={() => go("overview")}
          onOpenWorkspace={navigateWorkspace}
          onOpenTask={board.openTask}
        />
      ) : null}
      {view === "insights" ? <Insights projects={projects} revision={revision} onOpenProject={board.openProjectOnBoard} onExpired={onExpired} /> : null}
      {view === "agents" ? <Agents connections={connections} tokens={tokens} projects={projects} fineGrainedTokens={meta.capabilities?.fineGrainedTokens === 1} sessionWatchesSupported={meta.capabilities?.sessionWatches === 1} authRequired={authRequired} demo={meta.demo} hostOrderPending={hostOrderPending} hostOrderError={hostOrderError} onClearHostOrderError={clearHostOrderError} onReorderConnections={reorderConnections} onChange={() => setRevision((value) => value + 1)} onOpenTask={board.openTask} onboarding={guide.host} /> : null}
      {view === "modelSwitch" ? <ModelSwitch connections={connections} /> : null}
      {view === "templates" ? (templatesTabFromSearch(locationSearch) === "prompts"
        ? <PromptTemplates onTab={writeTemplatesTabUrl} onOpenTask={board.openTask} onChanged={() => setRevision((value) => value + 1)} />
        : <Templates connections={connections} projects={projects} onTab={writeTemplatesTabUrl} onChanged={(deletedTemplateId) => {
          if (deletedTemplateId) templateResource.applyMutation((current) => current.filter((item) => item.id !== deletedTemplateId));
          setRevision((value) => value + 1);
        }} />) : null}
      {view === "roles" ? <Roles onOpenTask={board.openTask} onChanged={() => setRevision((value) => value + 1)} /> : null}
      {view === "events" ? <Events projects={projects} onOpenTask={board.openTask} authRequired={authRequired} locationSearch={locationSearch} onSelectTab={(tab) => writeEventsTabUrl(tab, "push")} /> : null}
      {view === "schedules" ? <Schedules connections={connections} projects={projects} onOpenTask={board.openTask} /> : null}
      {view === "settings" ? <Settings meta={meta} humanName={humanName} projects={projects} connections={connections} templates={templates} dispatchEnabled={dispatchEnabled} onSaved={onHumanName} onProjectsChanged={() => setRevision((value) => value + 1)} onTaskTypesChanged={() => setRevision((value) => value + 1)} onExpired={onExpired} onFreeSessionSaved={setShowFreeSessions} onDispatchSaved={setDispatchEnabled} /> : null}
        </>
      )}
    </AppShell>
  );
}
