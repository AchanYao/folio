import { display, message, translate, wrapMessage, type DisplayText } from "@/lib/messages";
import { ChineseManagementBody, LanguageProvider, LanguageSelect, useLanguage, useTranslator } from "@/lib/language";
import { Feedback, ResourceError, notify } from "@/components/ui/feedback";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { FormEvent } from "react";
import { Clock, GitBranch, Inbox, ListTodo, LogOut, PanelLeftClose, PanelLeftOpen, Radio, Repeat, Search, Server, Settings as SettingsIcon, Settings2, X } from "lucide-react";
import { TASK_PRIORITIES, type ConnectionDto, type InboxItemDto, type MetaDto, type ProjectDto, type SessionDto, type TaskDto, type TaskPriority, type TokenDto, type WorkflowTemplateDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField, Field } from "@/components/ui/field";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { ApiError, api } from "@/lib/api";
import { projectOptionText } from "@/lib/project-label";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { FOLIO_REPOSITORY_URL } from "@/lib/docs";
import { errorText, taskPriorityLabel } from "@/lib/labels";
import { inboxSelectionFromSearch, inboxSelectionPath, isSharePath, pagePath, parsePagePath, type View } from "@/lib/page-route";
import { createDetailCache } from "@/lib/detail-cache";
import { readInboxAfterAction } from "@/lib/inbox-preference";
import { inboxActionVerb } from "@/lib/inbox-copy";
import {
  AUTO_NEXT_ACTION_GUARD_MS,
  applyLiveInbox,
  completeInboxItem,
  freezeInbox,
  mergeInboxPending,
  reopenInboxTask,
  resortInbox,
  selectInboxTask,
  sortInbox,
  type InboxSession,
  type InboxSort,
} from "@/lib/inbox-session";
import type { TaskDetailSnapshot } from "./views/detail";
import { SharePage } from "@/views/share-page";
import { notifyStageTimeouts } from "@/lib/notifications";
import { ThemeProvider, ThemeToggle } from "@/lib/theme";
import { useResource } from "@/lib/use-resource";
import { Agents } from "./views/agents";
import { Board, type BoardStartResult } from "./views/board";
import { TaskDetail } from "./views/detail";
import { Events } from "./views/events";
import { Login } from "./views/login";
import { Overview } from "./views/overview";
import { ModelSwitch } from "./views/model-switch";
import { Schedules } from "./views/schedules";
import { Settings } from "./views/settings";
import { Templates } from "./views/templates";

const management = [["templates", "workflowTemplates", GitBranch], ["events", "externalEvents", Radio], ["schedules", "schedules", Clock], ["modelSwitch", "autoModelSwitch", Repeat], ["agents", "hosts", Server]] as const;
const onboardingStorageKey = "folio.onboarding.v1";
const inboxHeadingHash = "#overview-inbox-heading";
const sidebarStorageKey = "folio.sidebar-collapsed";
type OnboardingResult = "completed" | "skipped";
type CreateResult = { project: ProjectDto } | { taskId: string };

function readOnboarding(): OnboardingResult | null {
  try {
    const saved = localStorage.getItem(onboardingStorageKey);
    if (saved === "completed" || saved === "skipped") return saved;
  } catch { /* Storage is optional. */ }
  return null;
}

function taskListKey(query: string, projectId: string, status: string, onlyWaiting: boolean, priority: string): string {
  return `${query.trim()}\n${projectId}\n${status}\n${onlyWaiting}\n${priority}`;
}

type StartHold = { task: TaskDto; minSeq: number };

function mergeStartedTask(listed: TaskDto, started: TaskDto): TaskDto {
  const currentAgent = started.currentAgent !== undefined && started.currentRunId === listed.currentRunId
    ? started.currentAgent
    : null;
  return {
    ...listed,
    ...started,
    projectName: started.projectName || listed.projectName,
    currentStageName: started.currentStageName ?? listed.currentStageName,
    currentStageKind: started.currentStageKind ?? listed.currentStageKind,
    currentStagePosition: started.currentStagePosition ?? listed.currentStagePosition,
    stageCount: started.stageCount ?? listed.stageCount,
    linkCount: started.linkCount ?? listed.linkCount,
    waitingOn: started.waitingOn ?? (started.workflowState === "waiting_dependencies" ? listed.waitingOn : undefined),
    currentAgent,
  };
}

function overlayStartHolds(incoming: TaskDto[], seq: number, holds: Map<string, StartHold>) {
  const drop: string[] = [];
  const seen = new Set(incoming.map((item) => item.id));
  for (const [id, hold] of holds) {
    if (!seen.has(id) && seq >= hold.minSeq) drop.push(id);
  }
  const tasks = incoming.map((item) => {
    const hold = holds.get(item.id);
    if (!hold || seq < hold.minSeq || item.updatedAt < hold.task.updatedAt) {
      if (!hold) return item;
      const merged = mergeStartedTask(item, hold.task);
      if (item.currentRunId !== hold.task.currentRunId) return merged;
      return { ...merged, currentAgent: item.currentAgent ?? null };
    }
    drop.push(item.id);
    return item;
  });
  return { tasks, drop };
}

export function App() {
  return <LanguageProvider><ThemeProvider><AppRoot /></ThemeProvider></LanguageProvider>;
}

function AppRoot() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  useEffect(() => {
    const sync = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  if (isSharePath(pathname)) return <SharePage />;
  return <SessionGate />;
}

function SessionGate() {
  const t = useTranslator();
  const [meta, setMeta] = useState<MetaDto | null>(null);
  const [bootError, setBootError] = useState(false);
  const [session, setSession] = useState<{ id: number; name: string; authRequired: boolean } | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [sessionProbe, setSessionProbe] = useState(0);
  // This browser preference outlives the login session, even without storage.
  const [onboarding, setOnboarding] = useState(readOnboarding);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem(sidebarStorageKey) === "1"; }
    catch { return false; }
  });
  const generation = useRef(0);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  function toggleSidebar() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    try { localStorage.setItem(sidebarStorageKey, next ? "1" : "0"); } catch { /* Keep this page usable. */ }
  }

  function finishOnboarding(result: OnboardingResult) {
    if (onboarding) return;
    const saved = readOnboarding();
    if (saved) {
      setOnboarding(saved);
      return;
    }
    setOnboarding(result);
    try { localStorage.setItem(onboardingStorageKey, result); } catch { /* Keep this page usable. */ }
  }

  useEffect(() => {
    function syncOnboarding() {
      const saved = readOnboarding();
      if (saved) setOnboarding(saved);
    }
    function onStorage(event: StorageEvent) {
      if (event.key === onboardingStorageKey) syncOnboarding();
    }
    window.addEventListener("storage", onStorage);
    syncOnboarding();
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const signIn = useCallback((csrf: string, name: string, authRequired = true) => {
    api.csrf = csrf;
    setSession({ id: ++generation.current, name, authRequired });
    setCheckingSession(false);
  }, []);

  const updateHumanName = useCallback((name: string) => {
    setSession((current) => current && current.name !== name ? { ...current, name } : current);
  }, []);

  const recheckSession = useCallback(() => {
    generation.current += 1;
    api.csrf = null;
    setSession(null);
    setCheckingSession(true);
    setSessionProbe((probe) => probe + 1);
  }, []);

  const expire = useCallback(() => {
    const current = sessionRef.current;
    if (current && generation.current === current.id) recheckSession();
  }, [recheckSession]);

  useLayoutEffect(() => {
    api.onSessionExpired = session ? expire : null;
    return () => { api.onSessionExpired = null; };
  }, [session, expire]);

  useEffect(() => {
    let stop = false;
    api.request<MetaDto>("/api/meta").then((data) => {
      if (!stop) setMeta(data);
    }).catch(() => { if (!stop) setBootError(true); });
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const initial = generation.current;
    const loadSession = () => api.request<SessionDto>("/api/auth/me", { signal });
    // Let the first tab's Set-Cookie land before other tabs ask for a session.
    const sessionRequest = navigator.locks
      ? navigator.locks.request("folio.session-bootstrap", { signal }, loadSession)
      : loadSession();
    sessionRequest.then((me) => {
      if (!signal.aborted && generation.current === initial) signIn(me.csrf, me.humanName, me.authRequired);
    }).catch((error: unknown) => {
      if (signal.aborted || generation.current !== initial) return;
      if (!(error instanceof ApiError && error.status === 401)) setBootError(true);
      setCheckingSession(false);
    });
    return () => controller.abort();
  }, [sessionProbe, signIn]);

  if (!meta || checkingSession || bootError) return <main className="login"><p className="muted">{bootError ? t("folioDidNotRespond") : t("readingLocalData")}</p></main>;
  if (!session) return <Login meta={meta} onIn={signIn} onPassphraseCleared={recheckSession} />;
  return <Desk key={session.id} meta={meta} authRequired={session.authRequired} humanName={session.name} onHumanName={updateHumanName} onExpired={expire} onboarding={onboarding} onFinishOnboarding={finishOnboarding} sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} />;
}

function Desk({ meta, authRequired, humanName, onHumanName, onExpired, onboarding, onFinishOnboarding, sidebarCollapsed, onToggleSidebar }: {
  meta: MetaDto;
  authRequired: boolean;
  humanName: string;
  onHumanName: (name: string) => void;
  onExpired: () => void;
  onboarding: OnboardingResult | null;
  onFinishOnboarding: (result: OnboardingResult) => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const navId = useId();
  const [manageOpen, setManageOpen] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const [route, setRoute] = useState(() => parsePagePath(window.location.pathname));
  const [locationSearch, setLocationSearch] = useState(() => window.location.search);
  const { view, taskId } = route;
  const [query, setQuery] = useState("");
  const [projectId, setProjectId] = useState("");
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [onlyWaiting, setOnlyWaiting] = useState(false);
  const [onlyFinished, setOnlyFinished] = useState(false);
  const [mode, setMode] = useState<"board" | "list">("board");
  const [revision, setRevision] = useState(0);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [tasksPhase, setTasksPhase] = useState<"loading" | "ready" | "error">("loading");
  const [tasksError, setTasksError] = useState<DisplayText | null>(null);
  const [taskReload, setTaskReload] = useState(0);
  const [searchHits, setSearchHits] = useState<TaskDto[]>([]);
  const [searchPhase, setSearchPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [searchError, setSearchError] = useState<DisplayText | null>(null);
  const [searchFor, setSearchFor] = useState("");
  const [searchReload, setSearchReload] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [tasksFor, setTasksFor] = useState("");
  const [creating, setCreating] = useState<"project" | "task" | null>(null);
  const [editingProject, setEditingProject] = useState(false);
  const projectResource = useResource<ProjectDto>("/api/projects", "projects", revision, onExpired);
  const { data: projects } = projectResource;
  const inboxResource = useResource<InboxItemDto>("/api/inbox", "items", revision, onExpired);
  const connectionResource = useResource<ConnectionDto>("/api/connections", "connections", revision, onExpired);
  const tokenResource = useResource<TokenDto>("/api/tokens", "tokens", revision, onExpired, view === "agents", false);
  const wideInbox = useMinWidth(1180);
  const [inboxSession, setInboxSession] = useState<InboxSession | null>(null);
  const [caughtUp, setCaughtUp] = useState(false);
  const inboxAddress = view === "overview" ? inboxSelectionFromSearch(locationSearch) : { taskId: null, done: false };
  const inboxDetailOpen = view === "overview" && (inboxSession !== null || caughtUp || inboxAddress.done || inboxAddress.taskId !== null);
  const needsTemplates = creating !== null || (view === "board" && Boolean(taskId)) || inboxDetailOpen
    || (view === "overview" && (editingProject || projects.some((project) => project.defaultTemplateId)));
  const templateResource = useResource<WorkflowTemplateDto>("/api/templates", "templates", revision, onExpired, needsTemplates, false);
  const { data: inbox } = inboxResource;
  const { data: connections } = connectionResource;
  const { data: tokens } = tokenResource;
  const { data: templates } = templateResource;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const onboardingTrigger = useRef<HTMLButtonElement | null>(null);
  const returnFocusTaskRef = useRef<string | null>(null);
  const taskSeq = useRef(0);
  const startHolds = useRef(new Map<string, StartHold>());
  const startHoldDrops = useRef<string[]>([]);
  const startingTasks = useRef(new Set<string>());
  const tasksKeyRef = useRef("");
  const searchSeq = useRef(0);
  const composing = useRef(false);
  const signedIn = humanName.length > 0;
  const detailCache = useRef(createDetailCache<TaskDetailSnapshot>(8));
  const sessionRef = useRef<InboxSession | null>(null);
  const lockedTask = useRef<string | null>(null);
  const guardTimer = useRef<number | null>(null);
  const leaveGuard = useRef<(action: () => void) => void>((action) => action());
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listScrollRestore = useRef<number | null>(null);
  const listScrollHandoff = useRef<number | null>(null);
  const inboxLive = useRef(inbox);
  inboxLive.current = inbox;
  const [decisionsLocked, setDecisionsLocked] = useState(false);

  function commitSession(next: InboxSession | null) {
    sessionRef.current = next;
    setInboxSession(next);
  }
  function clearDecisionGuard() {
    lockedTask.current = null;
    if (guardTimer.current !== null) window.clearTimeout(guardTimer.current);
    guardTimer.current = null;
    setDecisionsLocked(false);
  }
  function armDecisionGuard(id: string) {
    if (guardTimer.current !== null) window.clearTimeout(guardTimer.current);
    guardTimer.current = null;
    lockedTask.current = id;
    setDecisionsLocked(true);
  }
  function writeInboxUrl(selection: { taskId: string } | { done: true } | null, mode: "push" | "replace") {
    const url = inboxSelectionPath(selection);
    const state = selection ? { folio: "inbox" } : null;
    if (mode === "push") window.history.pushState(state, "", url);
    else window.history.replaceState(state, "", url);
    setLocationSearch(window.location.search);
    setRoute(parsePagePath(window.location.pathname));
  }
  function readDetailCache(id: string) {
    return detailCache.current.get(id);
  }
  function writeDetailCache(id: string, payload: TaskDetailSnapshot) {
    detailCache.current.set(id, payload);
  }
  function onFreshDetail(id: string) {
    if (lockedTask.current !== id || guardTimer.current !== null) return;
    guardTimer.current = window.setTimeout(() => {
      if (lockedTask.current !== id) return;
      lockedTask.current = null;
      guardTimer.current = null;
      setDecisionsLocked(false);
    }, AUTO_NEXT_ACTION_GUARD_MS);
  }
  function onFreshFailed(id: string) {
    if (lockedTask.current !== id) return;
    clearDecisionGuard();
  }
  function captureInboxScroll() {
    // Narrow screens scroll `.content` under the full-page detail. `.inbox-master` is not a scroller there, so its scrollTop is always 0.
    if (!wideInbox) {
      listScrollRestore.current = null;
      return;
    }
    const master = document.querySelector(".inbox-master");
    listScrollRestore.current = master instanceof HTMLElement ? master.scrollTop : 0;
  }
  function openInboxTask(id: string, ordered: InboxItemDto[]) {
    if (!sessionRef.current) listScrollHandoff.current = contentRef.current?.scrollTop ?? 0;
    leaveGuard.current(() => {
      clearDecisionGuard();
      setCaughtUp(false);
      const current = sessionRef.current;
      commitSession(current ? selectInboxTask(current, id) : freezeInbox(ordered, inboxLive.current, id));
      writeInboxUrl({ taskId: id }, current ? "replace" : "push");
    });
  }
  function stepInbox(delta: number) {
    const current = sessionRef.current;
    if (!current?.selectedId) return;
    const index = current.rows.findIndex((row) => row.item.taskId === current.selectedId);
    const row = current.rows[index + delta];
    if (!row) return;
    openInboxTask(row.item.taskId, []);
  }
  function closeInbox() {
    captureInboxScroll();
    leaveGuard.current(() => {
      clearDecisionGuard();
      setCaughtUp(false);
      commitSession(null);
      const state = window.history.state as { folio?: string } | null;
      if (state?.folio === "inbox") window.history.back();
      else writeInboxUrl(null, "replace");
    });
  }
  function refreshInboxList() {
    const current = sessionRef.current;
    if (!current) return;
    commitSession(mergeInboxPending(current, inboxLive.current, "priority"));
  }
  function onInboxSort(sort: InboxSort) {
    if (!wideInbox) return;
    const current = sessionRef.current;
    if (!current) return;
    commitSession(resortInbox(current, sort, inboxLive.current));
  }
  function onInboxAction(event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean }) {
    const current = sessionRef.current;
    if (!current) return;
    if (!event.ok) {
      if (!event.leftInbox) return;
      commitSession({
        ...current,
        rows: current.rows.map((row) => row.item.taskId === event.taskId ? { ...row, departed: true } : row),
      });
      return;
    }
    if (!event.leftInbox) return;
    const source = current.rows.find((row) => row.item.taskId === event.taskId)?.item;
    const mode = readInboxAfterAction();
    const outcome = completeInboxItem(current, event.taskId, mode);
    commitSession(outcome.session);
    if (mode !== "auto_next") return;
    const verbKey = inboxActionVerb[event.action] ?? "inboxHandled";
    notify({
      "zh-CN": translate("zh-CN", "inboxSettled", translate("zh-CN", verbKey), event.title),
      en: translate("en", "inboxSettled", translate("en", verbKey), event.title),
    }, source ? {
      label: message("inboxViewHandled"),
      onClick: () => {
        clearDecisionGuard();
        setCaughtUp(false);
        commitSession(reopenInboxTask(sessionRef.current ?? outcome.session, source));
        writeInboxUrl({ taskId: source.taskId }, "replace");
      },
    } : undefined);
    if (outcome.nextId) {
      armDecisionGuard(outcome.nextId);
      writeInboxUrl({ taskId: outcome.nextId }, "replace");
    } else {
      setCaughtUp(true);
      writeInboxUrl({ done: true }, "replace");
    }
  }

  useEffect(() => {
    if (view !== "overview") return;
    const selection = inboxSelectionFromSearch(locationSearch);
    if (selection.done) {
      setCaughtUp(true);
      return;
    }
    setCaughtUp(false);
    if (!selection.taskId) {
      commitSession(null);
      return;
    }
    const current = sessionRef.current;
    if (current?.selectedId === selection.taskId) return;
    if (current) {
      commitSession(selectInboxTask(current, selection.taskId));
      return;
    }
    if (!inboxResource.loaded) return;
    commitSession(freezeInbox(sortInbox(inboxLive.current, "priority"), inboxLive.current, selection.taskId));
  }, [view, locationSearch, inboxResource.loaded]);

  useEffect(() => {
    if (view !== "overview" || !sessionRef.current) return;
    commitSession(applyLiveInbox(sessionRef.current, inbox).session);
  }, [inbox, view]);

  useLayoutEffect(() => {
    if (inboxSession) {
      if (listScrollHandoff.current === null) return;
      const top = listScrollHandoff.current;
      listScrollHandoff.current = null;
      const master = document.querySelector(".inbox-master");
      if (master instanceof HTMLElement) master.scrollTop = top;
      return;
    }
    if (caughtUp || listScrollRestore.current === null) return;
    const top = listScrollRestore.current;
    listScrollRestore.current = null;
    if (contentRef.current) contentRef.current.scrollTop = top;
  }, [inboxSession, caughtUp]);

  useEffect(() => {
    // Desk only mounts after authentication; leave the login URL untouched.
    function syncRoute() {
      const { pathname, search, hash } = window.location;
      const next = parsePagePath(pathname);
      if (next.pathname !== pathname) {
        const url = next.pathname === "/" ? "/" : `${next.pathname}${search}${hash}`;
        window.history.replaceState(window.history.state, "", url);
      }
      setLocationSearch(search);
      setRoute(next);
    }
    syncRoute();
    window.addEventListener("popstate", syncRoute);
    return () => window.removeEventListener("popstate", syncRoute);
  }, []);

  function navigate(nextView: View, nextTaskId: string | null = null, hash = "") {
    const current = parsePagePath(window.location.pathname);
    if (current.view === nextView && current.taskId === nextTaskId && (!hash || window.location.hash === hash)) return;
    window.history.pushState(null, "", `${pagePath(nextView, nextTaskId)}${hash}`);
    setRoute(parsePagePath(window.location.pathname));
  }

  useEffect(() => {
    if (route.view === "overview" && window.location.hash === inboxHeadingHash) {
      contentRef.current?.querySelector<HTMLElement>(inboxHeadingHash)?.focus();
    }
  }, [route]);

  useEffect(() => {
    if (query.trim() === debouncedQuery.trim()) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query), 280);
    return () => window.clearTimeout(timer);
  }, [query, debouncedQuery]);

  useEffect(() => {
    setSearchIndex(0);
  }, [debouncedQuery]);

  useEffect(() => {
    if (!signedIn || view !== "board" || taskId) return;
    let stop = false;
    const load = (announce: boolean) => {
      const seq = ++taskSeq.current;
      const key = taskListKey(debouncedQuery, projectId, status, onlyWaiting, priority);
      if (announce) setTasksPhase("loading");
      const params = new URLSearchParams();
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
      if (projectId) params.set("projectId", projectId);
      if (status) params.set("status", status);
      if (priority) params.set("priority", priority);
      if (onlyWaiting) params.set("workflowState", "waiting_dependencies");
      api.request<{ tasks: TaskDto[] }>(`/api/tasks?${params.toString()}`).then((taskData) => {
        if (stop || seq !== taskSeq.current) return;
        tasksKeyRef.current = key;
        setTasks(() => {
          const applied = overlayStartHolds(taskData.tasks, seq, startHolds.current);
          startHoldDrops.current.push(...applied.drop);
          return applied.tasks;
        });
        setTasksFor(key);
        setTasksPhase("ready");
        setTasksError(null);
      }).catch((err: unknown) => {
        if (stop || seq !== taskSeq.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setTasksPhase("error");
        setTasksError(errorText(err));
        if (tasksKeyRef.current !== key) {
          tasksKeyRef.current = key;
          setTasks([]);
        }
        setTasksFor(key);
      });
    };
    load(true);
    const timer = window.setInterval(() => load(false), 5000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [signedIn, onExpired, revision, debouncedQuery, projectId, status, priority, onlyWaiting, taskReload, view, taskId]);

  useEffect(() => {
    if (startHoldDrops.current.length === 0) return;
    for (const id of startHoldDrops.current.splice(0)) startHolds.current.delete(id);
  }, [tasks]);

  useEffect(() => {
    if (!signedIn) return;
    const q = debouncedQuery.trim();
    const globalSearch = view !== "board" || taskId !== null;
    if (!q || !globalSearch) {
      setSearchHits([]);
      setSearchFor("");
      setSearchPhase("idle");
      setSearchError(null);
      return;
    }
    let stop = false;
    const seq = ++searchSeq.current;
    setSearchPhase("loading");
    setSearchHits([]);
    setSearchFor("");
    setSearchError(null);
    api.request<{ tasks: TaskDto[] }>(`/api/tasks?${new URLSearchParams({ q }).toString()}`).then((data) => {
      if (stop || seq !== searchSeq.current) return;
      setSearchHits(data.tasks);
      setSearchFor(q);
      setSearchPhase("ready");
    }).catch((err: unknown) => {
      if (stop || seq !== searchSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setSearchHits([]);
      setSearchFor("");
      setSearchPhase("error");
      setSearchError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, [signedIn, onExpired, debouncedQuery, view, taskId, searchReload]);

  useEffect(() => {
    if (!signedIn) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      event.preventDefault();
      setSearchOpen(true);
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [signedIn]);

  useEffect(() => {
    if (!searchOpen) return;
    const onPointer = (event: PointerEvent) => {
      const wrap = searchRef.current?.closest(".search-wrap");
      if (wrap && event.target instanceof Node && wrap.contains(event.target)) return;
      setSearchOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [searchOpen]);

  const inboxCount = inbox.length;
  // Reuses the inbox poll; the seen key keeps reloads and other tabs quiet.
  useEffect(() => {
    void notifyStageTimeouts(inbox);
  }, [inbox]);
  const liveCount = useMemo(() => connections.filter((item) => item.freshness === "live").length, [connections]);
  const searchQuery = query.trim();
  const searchReady = searchPhase === "ready" && searchFor.length > 0 && searchFor === searchQuery && searchFor === debouncedQuery.trim();
  const searchShown = searchReady ? searchHits.slice(0, 8) : [];
  const searchPanel = searchOpen && query.trim().length > 0 && (view !== "board" || taskId !== null);
  const searchActive = Math.min(searchIndex, Math.max(searchShown.length - 1, 0));
  const taskListAligned = tasksFor === taskListKey(query, projectId, status, onlyWaiting, priority);
  const boardTasks = taskListAligned ? tasks : [];
  const visibleTasks = onlyFinished ? boardTasks.filter((item) => item.status === "done" || item.status === "closed") : boardTasks;
  const boardPhase = taskListAligned ? tasksPhase : "loading";
  const boardError = taskListAligned ? tasksError : null;

  useEffect(() => {
    if (taskId) {
      returnFocusTaskRef.current = taskId;
      // On either return path, wait for refreshed results before restoring focus.
      setTasksPhase("loading");
      return;
    }
    if (view !== "board") {
      returnFocusTaskRef.current = null;
      return;
    }
    const id = returnFocusTaskRef.current;
    if (!id || boardPhase === "loading") return;
    returnFocusTaskRef.current = null;
    const item = contentRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`);
    const trigger = taskTriggerRef.current;
    (item ?? (trigger?.isConnected ? trigger : searchRef.current))?.focus();
  }, [view, taskId, boardPhase]);

  function clearQuery() {
    setQuery("");
    setDebouncedQuery("");
  }

  function clearFilters() {
    clearQuery();
    setProjectId("");
    setStatus("");
    setPriority("");
    setOnlyWaiting(false);
    setOnlyFinished(false);
  }

  function openFilteredStatus(next: string) {
    clearQuery();
    setProjectId("");
    setPriority("");
    setOnlyWaiting(false);
    setOnlyFinished(false);
    setStatus(next);
    navigate("board");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function openTask(id: string, trigger?: HTMLElement | null) {
    leaveGuard.current(() => finishOpenTask(id, trigger));
  }

  function finishOpenTask(id: string, trigger?: HTMLElement | null) {
    clearDecisionGuard();
    setCaughtUp(false);
    commitSession(null);
    const focusTarget = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (focusTarget) taskTriggerRef.current = focusTarget;
    navigate("board", id);
    setSearchOpen(false);
    contentRef.current?.scrollTo({ top: 0 });
  }

  function expandInbox() {
    const id = sessionRef.current?.selectedId;
    if (!id) return;
    leaveGuard.current(() => finishOpenTask(id));
  }

  function closeTask() {
    navigate("board");
  }

  function showFinishedHistory() {
    setMode("list");
    setOnlyFinished(status !== "done" && status !== "closed");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function showOnBoard() {
    navigate("board");
    setSearchOpen(false);
    contentRef.current?.scrollTo({ top: 0 });
  }

  function showSearchOnBoard() {
    setProjectId("");
    setStatus("");
    setPriority("");
    setOnlyWaiting(false);
    setOnlyFinished(false);
    showOnBoard();
  }

  function openSearchHit(id: string, trigger?: HTMLElement | null) {
    setProjectId("");
    setStatus("");
    setPriority("");
    setOnlyWaiting(false);
    setOnlyFinished(false);
    openTask(id, trigger);
  }

  function go(next: View) {
    if (next === "overview" && (sessionRef.current || caughtUp)) {
      captureInboxScroll();
      leaveGuard.current(() => {
        clearDecisionGuard();
        setCaughtUp(false);
        commitSession(null);
        writeInboxUrl(null, "replace");
        setSearchOpen(false);
      });
      return;
    }
    navigate(next);
    setSearchOpen(false);
    contentRef.current?.scrollTo({ top: 0 });
  }

  function onSearchKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (searchPanel) {
        setSearchOpen(false);
        return;
      }
      if (query) clearQuery();
      return;
    }
    if (event.key === "ArrowDown") {
      if (!searchPanel) return;
      event.preventDefault();
      setSearchIndex((index) => Math.min(index + 1, Math.max(searchShown.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      if (!searchPanel) return;
      event.preventDefault();
      setSearchIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!searchPanel) {
        if (searchQuery) showOnBoard();
        return;
      }
      if (!searchReady) return;
      const task = searchShown[searchActive];
      if (task) openSearchHit(task.id, event.currentTarget);
      else showSearchOnBoard();
    }
  }

  async function reloadBoardTasks() {
    const seq = ++taskSeq.current;
    const key = taskListKey(debouncedQuery, projectId, status, onlyWaiting, priority);
    const params = new URLSearchParams();
    if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
    if (projectId) params.set("projectId", projectId);
    if (status) params.set("status", status);
    if (priority) params.set("priority", priority);
    if (onlyWaiting) params.set("workflowState", "waiting_dependencies");
    const taskData = await api.request<{ tasks: TaskDto[] }>(`/api/tasks?${params.toString()}`);
    if (seq !== taskSeq.current) return;
    tasksKeyRef.current = key;
    setTasks(() => {
      const applied = overlayStartHolds(taskData.tasks, seq, startHolds.current);
      startHoldDrops.current.push(...applied.drop);
      return applied.tasks;
    });
    setTasksFor(key);
    setTasksPhase("ready");
    setTasksError(null);
  }

  async function startTaskFromBoard(taskId: string): Promise<BoardStartResult> {
    if (startingTasks.current.has(taskId)) return { ok: false, status: 0, code: "duplicate", message: message("boardStartStarting") };
    startingTasks.current.add(taskId);
    try {
      const started = await api.request<{ task: TaskDto }>(`/api/tasks/${taskId}/start`, { method: "POST", body: "{}" });
      const task = started.task;
      taskSeq.current += 1;
      startHolds.current.set(task.id, { task, minSeq: taskSeq.current + 1 });
      setTasks((current) => current.map((item) => item.id === task.id ? mergeStartedTask(item, task) : item));
      setRevision((value) => value + 1);
      return { ok: true, task };
    } catch (err) {
      if (!(err instanceof ApiError)) return { ok: false, status: 0, code: "network", message: errorText(err) };
      if (err.status === 401) return { ok: false, status: err.status, code: err.code, message: err.displayText };
      let refreshFailed = false;
      if (err.status === 404 || err.status === 409) {
        try {
          taskSeq.current += 1;
          await reloadBoardTasks();
        } catch (refreshErr) {
          if (refreshErr instanceof ApiError && refreshErr.status === 401) {
            return { ok: false, status: refreshErr.status, code: refreshErr.code, message: refreshErr.displayText };
          }
          refreshFailed = true;
        }
      }
      return { ok: false, status: err.status, code: err.code, message: err.displayText, refreshFailed };
    } finally {
      startingTasks.current.delete(taskId);
    }
  }

  const managementLinks = management.map(([id, label, Icon]) => <NavButton key={id} current={view === id} label={t(label)} icon={<Icon size={16} aria-hidden="true" />} count={id === "agents" ? liveCount || undefined : undefined} onClick={() => { setManageOpen(false); go(id); }} />);
  const sidebarAction = t(sidebarCollapsed ? "expandSidebar" : "collapseSidebar");
  const SidebarIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose;
  const inboxPanelOpen = inboxSession !== null || caughtUp;
  const selectedIndex = inboxSession?.selectedId ? inboxSession.rows.findIndex((row) => row.item.taskId === inboxSession.selectedId) : -1;
  const selectedRow = selectedIndex >= 0 && inboxSession ? inboxSession.rows[selectedIndex] : null;

  return (
    <div className="app-root">
      {meta.demo ? <div className="demo-banner">{t("demoBanner")}</div> : null}
      <div className={meta.demo ? "shell with-banner" : "shell"} data-sidebar-collapsed={sidebarCollapsed}>
        <aside className="rail">
          <div className="brand">
            <div className="brand-row">
              <button type="button" className="sidebar-toggle" aria-label={sidebarAction} title={sidebarAction} aria-expanded={!sidebarCollapsed} aria-controls={navId} onClick={onToggleSidebar}>
                <SidebarIcon size={16} aria-hidden="true" />
              </button>
              <h1>Folio</h1>
            </div>
            <p>{t("keepYourTasksWorkflowsAnd")}</p>
          </div>
          <nav id={navId} className="nav" aria-label={t("mainNavigation")}>
            <p className="rail-heading">{t("work")}</p>
            <NavButton current={view === "overview"} icon={<Inbox size={16} aria-hidden="true" />} label={t("overview")} count={inboxCount || undefined} onClick={() => go("overview")} />
            <NavButton current={view === "board"} icon={<ListTodo size={16} aria-hidden="true" />} label={t("tasks")} onClick={showOnBoard} />
            <div className="manage-links"><p className="rail-heading">{t("manage")}</p>{managementLinks}</div>
            <button type="button" className="nav-btn manage-toggle" ref={manageButton} aria-haspopup="dialog" aria-expanded={manageOpen} aria-current={view === "settings" || management.some(([id]) => id === view) ? "page" : undefined} onClick={() => setManageOpen(true)}><span className="nav-label"><Settings2 size={16} aria-hidden="true"/>{t("manage")}</span></button>
          </nav>
          <div className="rail-footer">
            <NavButton current={view === "settings"} icon={<SettingsIcon size={16} aria-hidden="true" />} label={t("settings")} onClick={() => go("settings")} />
          </div>
        </aside>
        <section className="main">
          <header className="topbar">
            <div className="search-wrap">
              <div className="search-field">
                <Search className="search-icon" size={14} aria-hidden="true" />
                <input
                  ref={searchRef}
                  className="search"
                  role="combobox"
                  aria-label={t("searchTasks")}
                  aria-expanded={searchPanel}
                  aria-controls="global-search-results"
                  aria-autocomplete="list"
                  aria-activedescendant={searchPanel && searchShown[searchActive] ? `search-opt-${searchShown[searchActive].id}` : undefined}
                  placeholder={t("searchPlaceholder")}
                  autoComplete="off"
                  value={query}
                  onChange={(event) => { setQuery(event.target.value); setSearchOpen(true); }}
                  onFocus={() => setSearchOpen(true)}
                  onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={() => { requestAnimationFrame(() => { composing.current = false; }); }}
                  onKeyDown={onSearchKey}
                />
                {query ? (
                  <button type="button" className="search-clear" aria-label={t("clearSearch")} onClick={() => { clearQuery(); searchRef.current?.focus(); }}>
                    <X size={14} aria-hidden="true" />
                  </button>
                ) : <kbd className="search-kbd">/</kbd>}
              </div>
              {searchPanel ? (
                <div id="global-search-results" role="listbox" aria-label={t("searchResults")} className="search-panel" onMouseDown={(event) => event.preventDefault()}>
                  <p className="visually-hidden" aria-live="polite">{searchReady ? t("matches", searchHits.length) : t("searching")}</p>
                  {searchPhase === "error" && searchQuery === debouncedQuery.trim() ? <p className="search-status">{searchError ? display(searchError, language) : t("searchFailed")} <button type="button" className="linkish" onClick={() => setSearchReload((value) => value + 1)}>{t("retry")}</button></p> : null}
                  {!searchReady && !(searchPhase === "error" && searchQuery === debouncedQuery.trim()) ? <p className="search-status">{t("searching20")}</p> : null}
                  {searchReady && searchHits.length === 0 ? (
                    <div className="search-status">
                      <p>{t("noMatchingTasks")}</p>
                      <button type="button" className="linkish" onClick={clearQuery}>{t("clearSearch")}</button>
                    </div>
                  ) : null}
                  {searchShown.map((task, index) => (
                    <button
                      key={task.id}
                      id={`search-opt-${task.id}`}
                      type="button"
                      role="option"
                      aria-selected={index === searchActive}
                      className="search-option"
                      data-active={index === searchActive}
                      onMouseEnter={() => setSearchIndex(index)}
                      onClick={() => openSearchHit(task.id, searchRef.current)}
                    >
                      <span className="row-title">{task.title}</span>
                      <span className="tiny">{task.projectName}</span>
                    </button>
                  ))}
                  <button type="button" className="search-foot" onClick={showSearchOnBoard}>{t("viewOnTaskBoard", searchReady ? t("boardSearchResultCount", searchHits.length) : "")}</button>
                </div>
              ) : null}
            </div>
            <LanguageSelect />
            <ThemeToggle />
            <Button asChild variant="outline" className="github-link">
              <a href={FOLIO_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" aria-label={t("starOnGitHub")} title={t("starOnGitHub")}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M12 .297a12 12 0 0 0-3.793 23.388c.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.81 1.305 3.495.998.108-.776.418-1.305.762-1.605-2.665-.3-5.466-1.334-5.466-5.931 0-1.31.468-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23a11.52 11.52 0 0 1 6.006 0c2.292-1.552 3.3-1.23 3.3-1.23.654 1.652.242 2.873.118 3.176.77.84 1.235 1.912 1.235 3.221 0 4.609-2.806 5.628-5.479 5.921.43.372.814 1.102.814 2.222 0 1.606-.015 2.899-.015 3.293 0 .322.216.694.825.576A12 12 0 0 0 12 .297Z" />
                </svg>
              </a>
            </Button>
            <div className="topbar-actions">
              <Button type="button" variant="outline" onClick={() => setCreating("project")}>{t("newProject")}</Button>
              <Button type="button" onClick={() => setCreating("task")} disabled={projects.length === 0}>{t("newTask")}</Button>
              {authRequired ? <Button type="button" variant="ghost" onClick={() => {
                void api.request("/api/auth/logout", { method: "POST" }).then(onExpired, onExpired);
              }}><LogOut size={16} aria-hidden="true" />{t("signOut")}</Button> : null}
            </div>
          </header>
          <div className="content" ref={contentRef}>
            <ResourceError label={t("project")} resource={projectResource} />
            <ResourceError label={t("hostConnections")} resource={connectionResource} />
            {view === "overview" ? <ResourceError label={t("backlog")} resource={inboxResource} /> : null}
            {view === "overview" && needsTemplates ? <ResourceError label={t("workflowTemplates")} resource={templateResource} /> : null}
            {view === "agents" ? <ResourceError label={t("tokens")} resource={tokenResource} /> : null}
            {view === "overview" ? (
              <div className="inbox-workspace" data-open={inboxPanelOpen ? "true" : undefined} data-wide={wideInbox ? "true" : undefined}>
                <div className="inbox-master">
                  <Overview
                    projects={projects}
                    templates={templates}
                    templatesLoaded={templateResource.loaded}
                    onEditingChange={setEditingProject}
                    inbox={inbox}
                    connections={connections}
                    onboarding={!onboarding && projectResource.loaded ? {
                      onCreate: (trigger) => {
                        onboardingTrigger.current = trigger;
                        setCreating(projects.length === 0 ? "project" : "task");
                      },
                      onSkip: () => onFinishOnboarding("skipped"),
                    } : undefined}
                    onOpenTask={openTask}
                    onOpenInbox={openInboxTask}
                    inboxView={inboxPanelOpen ? {
                      entries: inboxSession?.rows ?? [],
                      pendingCount: inboxSession?.pending.length ?? 0,
                      selectedId: inboxSession?.selectedId ?? null,
                      onSelect: (id) => openInboxTask(id, []),
                      onSort: onInboxSort,
                      onRefresh: () => {
                        if (caughtUp && !inboxSession?.selectedId) {
                          setCaughtUp(false);
                          commitSession(null);
                          writeInboxUrl(null, "replace");
                          return;
                        }
                        refreshInboxList();
                      },
                    } : null}
                    onOpenProject={(id) => { setProjectId(id); showOnBoard(); }}
                    onOpenStatus={openFilteredStatus}
                    onOpenAgents={() => go("agents")}
                    onProjectDeleted={(id) => { if (projectId === id) setProjectId(""); }}
                    onChanged={() => setRevision((value) => value + 1)}
                  />
                </div>
                {inboxPanelOpen ? (
                  <div className="inbox-detail" data-inbox-panel ref={panelRef}>
                    {caughtUp && !inboxSession?.selectedId ? (
                      <div className="inbox-done">
                        <h2>{t("inboxDoneTitle")}</h2>
                        <p>{t("inboxDoneBody")}</p>
                        {(inboxSession?.pending.length ?? 0) > 0 ? <Button type="button" onClick={() => { setCaughtUp(false); commitSession(null); writeInboxUrl(null, "replace"); }}>{t("inboxRefreshList")}</Button> : null}
                        <Button type="button" variant="outline" onClick={closeInbox}>{t("inboxClosePanel")}</Button>
                      </div>
                    ) : inboxSession?.selectedId ? (
                      <TaskDetail
                        taskId={inboxSession.selectedId}
                        projects={projects}
                        connections={connections}
                        templates={templates}
                        templateResource={templateResource}
                        revision={revision}
                        onChanged={() => setRevision((value) => value + 1)}
                        onClose={closeInbox}
                        onOpenTask={openTask}
                        authRequired={authRequired}
                        inbox={{
                          wide: wideInbox,
                          item: selectedRow?.item ?? null,
                          handled: Boolean(selectedRow?.handled),
                          departed: Boolean(selectedRow && selectedRow.departed && !selectedRow.handled),
                          index: selectedIndex >= 0 ? selectedIndex + 1 : null,
                          total: inboxSession.rows.length,
                          canPrevious: selectedIndex > 0,
                          canNext: selectedIndex >= 0 && selectedIndex < inboxSession.rows.length - 1,
                          decisionsLocked: decisionsLocked && lockedTask.current === inboxSession.selectedId,
                          onPrevious: () => stepInbox(-1),
                          onNext: () => stepInbox(1),
                          onExpand: expandInbox,
                          onInboxAction,
                          readCache: readDetailCache,
                          writeCache: writeDetailCache,
                          onFresh: onFreshDetail,
                          onFreshFailed,
                          onBindLeaveGuard: (guard) => { leaveGuard.current = guard; },
                          resetScroll: () => { if (panelRef.current) panelRef.current.scrollTop = 0; },
                        }}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            {view === "board" && taskId ? (
              <TaskDetail
                key={taskId}
                taskId={taskId}
                projects={projects}
                connections={connections}
                templates={templates}
                templateResource={templateResource}
                revision={revision}
                onChanged={() => setRevision((value) => value + 1)}
                onClose={closeTask}
                onOpenTask={openTask}
                authRequired={authRequired}
              />
            ) : null}
            {view === "board" && !taskId ? (
              <Board
                tasks={visibleTasks}
                projects={projects}
                projectId={projectId}
                status={status}
                priority={priority}
                onlyWaiting={onlyWaiting}
                onlyFinished={onlyFinished}
                inboxCount={inboxCount}
                query={query}
                mode={mode}
                activeId={taskId}
                phase={boardPhase}
                error={boardError}
                onProject={setProjectId}
                onStatus={(next) => { setStatus(next); setOnlyFinished(false); }}
                onPriority={setPriority}
                onOnlyWaiting={setOnlyWaiting}
                onOnlyFinished={setOnlyFinished}
                onOpenInbox={() => { navigate("overview", null, inboxHeadingHash); setSearchOpen(false); }}
                onMode={setMode}
                onFinishedHistory={showFinishedHistory}
                onOpen={openTask}
                onClearQuery={clearQuery}
                onClearFilters={clearFilters}
                onRetry={() => setTaskReload((value) => value + 1)}
                onStartTask={startTaskFromBoard}
              />
            ) : null}
            {view === "agents" ? <Agents connections={connections} tokens={tokens} onChange={() => setRevision((value) => value + 1)} /> : null}
            {view === "modelSwitch" ? <ModelSwitch connections={connections} /> : null}
            {view === "templates" || view === "events" || view === "schedules" ? <ChineseManagementBody>
              {view === "templates" ? <Templates policyLanguage={language} connections={connections} onChanged={(deletedTemplateId) => {
                if (deletedTemplateId) templateResource.applyMutation((current) => current.filter((item) => item.id !== deletedTemplateId));
                setRevision((value) => value + 1);
              }} /> : null}
              {view === "events" ? <Events projects={projects} onOpenTask={openTask} /> : null}
              {view === "schedules" ? <Schedules connections={connections} projects={projects} onOpenTask={openTask} /> : null}
            </ChineseManagementBody> : null}
            {view === "settings" ? <Settings humanName={humanName} onSaved={onHumanName} onExpired={onExpired} /> : null}
          </div>
        </section>
      </div>
      <Dialog open={manageOpen} onOpenChange={setManageOpen} title={t("manage")} description={t("chooseAManagementPage")} onCloseAutoFocus={(event) => { event.preventDefault(); manageButton.current?.focus(); }}>
        <nav className="manage-menu" aria-label={t("managementPages")}>{managementLinks}<NavButton current={view === "settings"} label={t("settings")} icon={<SettingsIcon size={16} aria-hidden="true" />} onClick={() => { setManageOpen(false); go("settings"); }} /></nav><Button type="button" variant="ghost" onClick={() => setManageOpen(false)}>{t("cancel")}</Button>
      </Dialog>
      <Feedback />
      <CreateDialog
        kind={creating}
        projects={projects}
        defaultProjectId={view === "board" && projectId ? projectId : projects.find((item) => item.isDefault)?.id ?? projects[0]?.id ?? ""}
        templates={templates}
        templateResource={templateResource}
        connections={connections}
        onClose={() => setCreating(null)}
        onCloseAutoFocus={(event) => {
          const trigger = onboardingTrigger.current;
          onboardingTrigger.current = null;
          if (!trigger?.isConnected) return;
          event.preventDefault();
          trigger.focus();
        }}
        onRefresh={() => setRevision((value) => value + 1)}
        onTaskSaved={() => onFinishOnboarding("completed")}
        onCreated={(created) => {
          if ("project" in created) {
            const { project } = created;
            projectResource.applyMutation((current) => [project, ...current.filter((item) => item.id !== project.id)]);
            notify(message("projectCreated"));
          } else {
            notify(message("taskCreated"));
            openTask(created.taskId);
          }
          setCreating(null);
          setRevision((value) => value + 1);
        }}
      />
    </div>
  );
}

function NavButton({ current, icon, label, short = label, count, onClick }: { current: boolean; icon: ReactNode; label: string; short?: string; count?: number; onClick: () => void }) {
  return (
    <button type="button" className="nav-btn" aria-label={label} title={label} aria-current={current ? "page" : undefined} onClick={onClick}>
      <span className="nav-label">{icon}<span className="nav-full">{label}</span><span className="nav-short">{short}</span></span>
      {count ? <span className="count">{count}</span> : null}
    </button>
  );
}

function useMinWidth(px: number) {
  const [matches, setMatches] = useState(() => window.innerWidth >= px);
  useEffect(() => {
    const sync = () => setMatches(window.innerWidth >= px);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [px]);
  return matches;
}

function CreateDialog({
  kind,
  projects,
  defaultProjectId,
  templates,
  templateResource,
  connections,
  onClose,
  onCloseAutoFocus,
  onRefresh,
  onTaskSaved,
  onCreated,
}: {
  kind: "project" | "task" | null;
  projects: ProjectDto[];
  defaultProjectId: string;
  templates: WorkflowTemplateDto[];
  templateResource: { loaded: boolean; error: DisplayText | null; retry: () => void };
  connections: ConnectionDto[];
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onRefresh: () => void;
  onTaskSaved: () => void;
  onCreated: (created: CreateResult) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const [projectChoice, setProjectChoice] = useState(defaultProjectId || projects.find((item) => item.isDefault)?.id || projects[0]?.id || "");
  const [templateId, setTemplateId] = useState("");
  const [priorityChoice, setPriorityChoice] = useState<TaskPriority>("none");
  const [startNow, setStartNow] = useState(true);
  const startHintId = useId();
  const [createdTask, setCreatedTask] = useState<Pick<TaskDto, "id" | "templateId"> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [projectConnection, setProjectConnection] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [worktreeBase, setWorktreeBase] = useState("");
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [taskWorktreeBase, setTaskWorktreeBase] = useState("");
  const [cwdCatalog, setCwdCatalog] = useState<{ connectionId: string; projects: CatalogProject[]; error?: DisplayText; loading?: boolean }>({ connectionId: "", projects: [] });
  const catalogSeq = useRef(0);
  const catalogConnection = useRef("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [selectedCatalogId, setSelectedCatalogId] = useState("");
  const catalogRadio = useId();
  const importHint = useId();
  const opened = useRef<string | null>(null);
  const creating = useRef(false);

  useEffect(() => {
    if (kind !== "project") return;
    setWorktreeBase("");
    setWorktreeEnabled(true);
  }, [kind]);

  useEffect(() => {
    const requested = projectConnection;
    const switched = catalogConnection.current !== requested;
    catalogConnection.current = requested;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    setSelectedCatalogId("");
    if (switched) setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [] });
      return;
    }
    setCwdCatalog({ connectionId: requested, projects: [], loading: true });
    api.request<{ projects?: CatalogProject[]; workspaces?: Array<{ id?: string; cwd: string; title?: string | null }> }>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: catalogProjects(payload) });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: [], error: errorText(err) });
    });
  }, [projectConnection, catalogAttempt]);
  const catalogLoading = Boolean(projectConnection && cwdCatalog.connectionId === projectConnection && cwdCatalog.loading);
  const cwdProjects = cwdCatalog.connectionId === projectConnection && !catalogLoading ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === projectConnection ? cwdCatalog.error : undefined;
  const selectedCatalog = cwdProjects.find((item) => item.id === selectedCatalogId) ?? null;

  useEffect(() => {
    if (kind !== "task") {
      if (!creating.current) opened.current = null;
      return;
    }
    if (opened.current === "task") return;
    opened.current = "task";
    const preferred = projects.some((item) => item.id === defaultProjectId)
      ? defaultProjectId
      : projects.find((item) => item.isDefault)?.id ?? projects[0]?.id ?? "";
    setProjectChoice(preferred);
    setTemplateId("");
    setPriorityChoice("none");
    setStartNow(true);
    setCreatedTask(null);
    setError(null);
    setSubmitting(false);
  }, [kind, projects, defaultProjectId]);

  useEffect(() => {
    if (kind !== "task") return;
    setTaskWorktreeBase("");
  }, [kind, projectChoice]);

  const chosen = projects.find((item) => item.id === projectChoice);
  const templateList = templates ?? [];
  const defaultTemplate = templateList.find((item) => item.id === chosen?.defaultTemplateId);
  const canStartNow = Boolean(templateId || chosen?.defaultTemplateId);
  const willStartNow = startNow && canStartNow;
  const projectWorktree = chosen?.worktreeEnabled !== false;
  const taskTemplateId = templateId || chosen?.defaultTemplateId || "";
  const taskTemplate = templateList.find((item) => item.id === taskTemplateId);
  const noStartStage = projectWorktree && Boolean(taskTemplate && taskTemplate.stages.length > 0 && taskTemplate.stages.every((stage) => !stage.isolateWorkspace));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || creating.current) return;
    creating.current = true;
    const form = new FormData(event.currentTarget);
    setError(null);
    setSubmitting(true);
    try {
      if (kind === "project") {
        const template = String(form.get("defaultTemplateId") ?? "");
        const connection = String(form.get("defaultConnectionId") ?? "");
        const { project } = await api.request<{ project: ProjectDto }>("/api/projects", {
          method: "POST",
          body: JSON.stringify({
            name: form.get("name"),
            summary: form.get("summary"),
            defaultTemplateId: template || null,
            defaultConnectionId: connection || null,
            defaultCwd: form.get("defaultCwd") ?? "",
            worktreeBase: worktreeBase || null,
            worktreeEnabled,
            maxConcurrency: Number(form.get("maxConcurrency") ?? 0),
            schedulingPolicy: form.get("schedulingPolicy") === "earlier_first" ? "earlier_first" : "continue_current",
          }),
        });
        onCreated({ project });
        return;
      }
      const worktree = {
        worktreeEnabled: null,
        worktreeBase: chosen?.worktreeEnabled === false || taskWorktreeBase === "" ? null : taskWorktreeBase,
      };
      const startBody = JSON.stringify({ ...(templateId ? { templateId } : {}), ...worktree });
      if (createdTask) {
        const path = `/api/tasks/${createdTask.id}`;
        if (!templateId && createdTask.templateId) {
          await api.request(path, { method: "PATCH", body: JSON.stringify({ templateId: null }) });
          setCreatedTask({ id: createdTask.id, templateId: null });
        }
        await api.request(`${path}/start`, { method: "POST", body: startBody });
        onCreated({ taskId: createdTask.id });
        return;
      }
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: projectChoice,
          templateId: templateId || null,
          title: form.get("title"),
          description: form.get("description"),
          acceptanceCriteria: form.get("acceptanceCriteria"),
          nextAction: form.get("nextAction"),
          priority: priorityChoice,
          ...worktree,
        }),
      });
      if (created.task.id) onTaskSaved();
      if (willStartNow) {
        try {
          await api.request(`/api/tasks/${created.task.id}/start`, { method: "POST", body: startBody });
        } catch (err) {
          setCreatedTask({ id: created.task.id, templateId: created.task.templateId });
          onRefresh();
          setError(wrapMessage("taskCreatedWithoutStarting", errorText(err)));
          return;
        }
      }
      onCreated({ taskId: created.task.id });
    } catch (err) {
      setError(errorText(err));
    } finally {
      creating.current = false;
      setSubmitting(false);
    }
  }

  function chooseCatalog(id: string) {
    if (creating.current) return;
    setError(null);
    if (!id) {
      const current = cwdProjects.find((item) => item.id === selectedCatalogId);
      setSelectedCatalogId("");
      if (current && defaultCwd === current.rootPath) setDefaultCwd("");
      return;
    }
    const project = cwdProjects.find((item) => item.id === id);
    if (!project) return;
    setSelectedCatalogId(project.id);
    setDefaultCwd(project.rootPath);
  }

  async function importSelected() {
    const project = selectedCatalog;
    if (submitting || creating.current || !project || !projectConnection || cwdCatalog.connectionId !== projectConnection) return;
    const name = project.name.trim();
    const root = project.rootPath.trim();
    if (!name) {
      setError(message("importNameMissing"));
      return;
    }
    if (name.length > 80) {
      setError(message("importNameTooLong"));
      return;
    }
    if (!root || root.length > 2000) {
      setError(message("importPathTooLong"));
      return;
    }
    creating.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const { project: created } = await api.request<{ project: ProjectDto }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          importPaseo: true,
          name,
          defaultConnectionId: projectConnection,
          defaultCwd: root,
        }),
      });
      onCreated({ project: created });
    } catch (err) {
      setError(errorText(err));
    } finally {
      creating.current = false;
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={kind !== null} onOpenChange={(open) => { if (!open && !creating.current) onClose(); }} title={kind === "project" ? t("newProject") : t("newTask")} onCloseAutoFocus={onCloseAutoFocus}>
      <form className="form-grid" onSubmit={submit}>
        {!templateResource.loaded && !templateResource.error ? <p className="tiny" role="status">{t("loadingWorkflowTemplates")}</p> : null}
        <ResourceError label={t("workflowTemplates")} resource={templateResource} />
        {kind === "project" ? (
          <>
            <ConstraintField label={t("name")}><input name="name" required /></ConstraintField>
            <Field label={t("summary")}><input name="summary" /></Field>
            <Field label={t("defaultTemplate")}>
              <select name="defaultTemplateId" defaultValue="">
                <option value="">{t("none")}</option>
                {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label={t("defaultPaseoConnection")}>
              <select name="defaultConnectionId" value={projectConnection} onChange={(event) => setProjectConnection(event.target.value)}>
                <option value="">{t("none")}</option>
                {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <fieldset className="catalog-projects">
              <legend>{t("linkAPaseoProject")}</legend>
              {!projectConnection ? <p className="tiny">{t("importNoHost")}</p> : <p id={importHint} className="tiny">{t("importPaseoHint")}</p>}
              {projectConnection && catalogError ? (
                <>
                  <p className="note bad" role="alert">{display(catalogError, language)}</p>
                  <Button type="button" variant="outline" onClick={() => setCatalogAttempt((value) => value + 1)}>{t("retry")}</Button>
                </>
              ) : null}
              {catalogLoading ? <p className="tiny" role="status">{t("importCatalogLoading")}</p> : null}
              {projectConnection && !catalogError && !catalogLoading && cwdProjects.length === 0 ? <p className="tiny" role="status">{t("importNoProjects")}</p> : null}
              {cwdProjects.length > 0 ? (
                <>
                  <label className="choice">
                    <input type="radio" name={catalogRadio} checked={!selectedCatalog} onChange={() => chooseCatalog("")} />
                    <span>{t("doNotLink")}</span>
                  </label>
                  {cwdProjects.map((item) => (
                    <label className="choice" key={item.id}>
                      <input type="radio" name={catalogRadio} checked={selectedCatalog?.id === item.id} onChange={() => chooseCatalog(item.id)} />
                      <span>
                        <span className="catalog-project-name">{item.name}</span>
                        <span className="catalog-project-root">{item.rootPath}</span>
                      </span>
                    </label>
                  ))}
                  {selectedCatalog ? null : <p className="tiny">{t("importChooseFirst")}</p>}
                  <Button type="button" className="catalog-import" disabled={!selectedCatalog || submitting} aria-describedby={importHint} onClick={() => void importSelected()}>{t("importPaseoProject")}</Button>
                </>
              ) : null}
            </fieldset>
            <Field label={t("defaultWorkingDirectory")} hint={t("canBeEditedManually")}>
              <input name="defaultCwd" value={defaultCwd} onChange={(event) => setDefaultCwd(event.target.value)} />
            </Field>
            <label className="tiny"><input type="checkbox" checked={worktreeEnabled} onChange={(event) => setWorktreeEnabled(event.target.checked)} />{t("worktreeEnabledLabel")}</label>
            <WorktreeBaseField connectionId={projectConnection} cwd={defaultCwd} value={worktreeBase} onChange={setWorktreeBase} />
            <ConstraintField label={t("concurrencyLimit")} hint={t("concurrencyLimitHint")}><input name="maxConcurrency" type="number" min={0} max={100} defaultValue={0} /></ConstraintField>
            <Field label={t("schedulingRule")} hint={t("schedulingRuleHint")}>
              <select name="schedulingPolicy" defaultValue="continue_current">
                <option value="continue_current">{t("schedulingContinueCurrent")}</option>
                <option value="earlier_first">{t("schedulingEarlierFirst")}</option>
              </select>
            </Field>
          </>
        ) : (
          <>
            <Field label={t("project")}>
              <select aria-label={t("project")} value={projectChoice} disabled={submitting || Boolean(createdTask)} onChange={(event) => {
                if (creating.current || createdTask) return;
                const next = event.target.value;
                setProjectChoice(next);
                setTemplateId("");
              }}>
                {projects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
              </select>
            </Field>
            <Field label={t("workflowTemplate")}>
              <select aria-label={t("workflowTemplate")} value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                <option value="">{chosen?.defaultTemplateId
                  ? defaultTemplate ? t("followProjectDefaultNow", defaultTemplate.name) : t("followProjectDefault")
                  : t("noTemplatePreference")}</option>
                {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}{chosen?.defaultTemplateId === item.id ? t("projectDefault") : ""}</option>)}
              </select>
            </Field>
            <label className="tiny"><input type="checkbox" checked={willStartNow} disabled={!canStartNow} aria-describedby={templateId ? startHintId : undefined} onChange={(event) => setStartNow(event.target.checked)} />{t("startAfterCreating")}</label>
            {templateId ? <p className="tiny" id={startHintId}>{t("createTaskHelp")}</p> : null}
            {!willStartNow ? <p className="tiny">{t("createTaskDeferredHelp")}</p> : null}
            <ConstraintField label={t("title")}><input name="title" required /></ConstraintField>
            <Field label={t("taskPriority")}>
              <select aria-label={t("taskPriority")} value={priorityChoice} onChange={(event) => {
                const next = event.target.value;
                if (TASK_PRIORITIES.some((item) => item === next)) setPriorityChoice(next as TaskPriority);
              }}>
                {TASK_PRIORITIES.map((item) => <option key={item} value={item}>{taskPriorityLabel(item, language)}</option>)}
              </select>
            </Field>
            <Field label={t("description")}><textarea name="description" /></Field>
            {projectWorktree ? (
              <>
                <WorktreeBaseField
                  connectionId={chosen?.defaultConnectionId ?? ""}
                  cwd={chosen?.defaultCwd ?? ""}
                  value={taskWorktreeBase}
                  emptyLabel={chosen?.worktreeBase ? t("followProjectBase", chosen.worktreeBase) : t("followProjectPaseoDefault")}
                  onChange={setTaskWorktreeBase}
                />
                {!chosen?.defaultConnectionId || !(chosen.defaultCwd ?? "").trim() ? <p className="note">{t("worktreeBaseNeedsProjectDir")}</p> : null}
                {noStartStage ? <p className="tiny" role="status">{t("worktreeNoStartStage")}</p> : null}
              </>
            ) : null}
            <details className="stage-advanced">
              <summary>{t("advancedSettings")}</summary>
              <Field label={t("nextStep")}><input name="nextAction" /></Field>
              <Field label={t("acceptanceCriteria")}><textarea name="acceptanceCriteria" /></Field>
            </details>
          </>
        )}
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button type="submit" disabled={submitting}>{createdTask ? t("retryStartingWorkflow") : t("save")}</Button>
          {createdTask ? <Button type="button" variant="outline" onClick={() => onCreated({ taskId: createdTask.id })}>{t("openTask")}</Button> : null}
        </div>
      </form>
    </Dialog>
  );
}
