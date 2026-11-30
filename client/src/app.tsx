import { Feedback, notify } from "@/components/ui/feedback";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { FormEvent } from "react";
import { Clock, Settings2, GitBranch, Inbox, ListTodo, LogOut, Radio, Search, Server, X } from "lucide-react";
import type { AgentIdentityDto, ConnectionDto, InboxItemDto, MetaDto, ProjectDto, TaskDto, TokenDto, WorkflowTemplateDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { explainError } from "@/lib/labels";
import { useResource } from "@/lib/use-resource";
import { Agents } from "./views/agents";
import { Board } from "./views/board";
import { TaskDetail } from "./views/detail";
import { Events } from "./views/events";
import { Login } from "./views/login";
import { Overview } from "./views/overview";
import { Schedules } from "./views/schedules";
import { Templates } from "./views/templates";

type View = "overview" | "board" | "templates" | "events" | "schedules" | "agents";

const management = [["templates", "流程模板", GitBranch], ["events", "外部事件", Radio], ["schedules", "定时任务", Clock], ["agents", "宿主机", Server]] as const;

function taskListKey(query: string, projectId: string, status: string, owner: string): string {
  return `${query.trim()}\n${projectId}\n${status}\n${owner}`;
}

export function App() {
  const [meta, setMeta] = useState<MetaDto | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [session, setSession] = useState<{ id: number; name: string } | null>(null);
  const generation = useRef(0);

  const signIn = useCallback((csrf: string, name: string) => {
    api.csrf = csrf;
    setSession({ id: ++generation.current, name });
  }, []);

  const expire = useCallback(() => {
    if (!session || generation.current !== session.id) return;
    generation.current += 1;
    api.csrf = null;
    setSession(null);
  }, [session]);

  useEffect(() => {
    let stop = false;
    const initial = generation.current;
    api.request<MetaDto>("/api/meta").then((data) => {
      if (!stop) setMeta(data);
    }).catch(() => { if (!stop) setBootError("Folio 没有响应。"); });
    api.request<{ humanName: string; csrf: string }>("/api/auth/me").then((me) => {
      if (!stop && generation.current === initial) signIn(me.csrf, me.humanName);
    }).catch(() => {});
    return () => { stop = true; };
  }, [signIn]);

  if (!meta) return <main className="login"><p className="muted">{bootError ?? "正在读取本机数据…"}</p></main>;
  if (!session) return <Login meta={meta} onIn={signIn} />;
  return <Desk key={session.id} meta={meta} humanName={session.name} onExpired={expire} />;
}

function Desk({ meta, humanName, onExpired }: { meta: MetaDto; humanName: string; onExpired: () => void }) {
  const [manageOpen, setManageOpen] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<View>("overview");
  const [taskId, setTaskId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [projectId, setProjectId] = useState("");
  const [status, setStatus] = useState("");
  const [owner, setOwner] = useState("");
  const [mode, setMode] = useState<"board" | "list">("board");
  const [revision, setRevision] = useState(0);
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [tasksPhase, setTasksPhase] = useState<"loading" | "ready" | "error">("loading");
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [taskReload, setTaskReload] = useState(0);
  const [searchHits, setSearchHits] = useState<TaskDto[]>([]);
  const [searchPhase, setSearchPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [searchError, setSearchError] = useState<string | null>(null);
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
  const identityResource = useResource<AgentIdentityDto>("/api/identities", "identities", revision, onExpired);
  const tokenResource = useResource<TokenDto>("/api/tokens", "tokens", revision, onExpired, view === "agents", false);
  const needsTemplates = creating !== null || (view === "overview" && (editingProject || projects.some((project) => project.defaultTemplateId)));
  const templateResource = useResource<WorkflowTemplateDto>("/api/templates", "templates", revision, onExpired, needsTemplates, false);
  const { data: inbox } = inboxResource;
  const { data: connections } = connectionResource;
  const { data: identities } = identityResource;
  const { data: tokens } = tokenResource;
  const { data: templates } = templateResource;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const taskSeq = useRef(0);
  const tasksKeyRef = useRef("");
  const searchSeq = useRef(0);
  const composing = useRef(false);

  useEffect(() => {
    if (query.trim() === debouncedQuery.trim()) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query), 280);
    return () => window.clearTimeout(timer);
  }, [query, debouncedQuery]);

  useEffect(() => {
    setSearchIndex(0);
  }, [debouncedQuery]);

  useEffect(() => {
    if (!humanName || view !== "board" || taskId) return;
    let stop = false;
    const load = (announce: boolean) => {
      const seq = ++taskSeq.current;
      const key = taskListKey(debouncedQuery, projectId, status, owner);
      if (announce) setTasksPhase("loading");
      const params = new URLSearchParams();
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
      if (projectId) params.set("projectId", projectId);
      if (status) params.set("status", status);
      if (owner === "human") params.set("ownerType", "human");
      if (owner && owner !== "human") params.set("ownerAgentKey", owner);
      api.request<{ tasks: TaskDto[] }>(`/api/tasks?${params.toString()}`).then((taskData) => {
        if (stop || seq !== taskSeq.current) return;
        tasksKeyRef.current = key;
        setTasks(taskData.tasks);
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
        setTasksError(explainError(err));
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
  }, [humanName, onExpired, revision, debouncedQuery, projectId, status, owner, taskReload, view, taskId]);

  useEffect(() => {
    if (!humanName) return;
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
      setSearchError(explainError(err));
    });
    return () => {
      stop = true;
    };
  }, [humanName, onExpired, debouncedQuery, view, taskId, searchReload]);

  useEffect(() => {
    if (!humanName) return;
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
  }, [humanName]);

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
  const liveCount = useMemo(() => connections.filter((item) => item.freshness === "live").length, [connections]);
  const searchQuery = query.trim();
  const searchReady = searchPhase === "ready" && searchFor.length > 0 && searchFor === searchQuery && searchFor === debouncedQuery.trim();
  const searchShown = searchReady ? searchHits.slice(0, 8) : [];
  const searchPanel = searchOpen && query.trim().length > 0 && (view !== "board" || taskId !== null);
  const searchActive = Math.min(searchIndex, Math.max(searchShown.length - 1, 0));
  const taskListAligned = tasksFor === taskListKey(query, projectId, status, owner);
  const boardTasks = taskListAligned ? tasks : [];
  const boardPhase = taskListAligned ? tasksPhase : "loading";
  const boardError = taskListAligned ? tasksError : null;

  function clearQuery() {
    setQuery("");
    setDebouncedQuery("");
  }

  function clearFilters() {
    clearQuery();
    setProjectId("");
    setStatus("");
    setOwner("");
  }

  function openFilteredStatus(next: string) {
    clearQuery();
    setProjectId("");
    setOwner("");
    setStatus(next);
    setTaskId(null);
    setView("board");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function openTask(id: string, trigger?: HTMLElement | null) {
    const focusTarget = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (focusTarget) taskTriggerRef.current = focusTarget;
    setTaskId(id);
    setView("board");
    setSearchOpen(false);
    contentRef.current?.scrollTo({ top: 0 });
  }

  function closeTask() {
    const id = taskId;
    setTaskId(null);
    window.setTimeout(() => {
      const card = id ? document.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`) : null;
      if (card) {
        card.focus();
        return;
      }
      taskTriggerRef.current?.focus();
    }, 0);
  }

  function showOnBoard() {
    setView("board");
    setTaskId(null);
    setSearchOpen(false);
    contentRef.current?.scrollTo({ top: 0 });
  }

  function showSearchOnBoard() {
    setProjectId("");
    setStatus("");
    setOwner("");
    showOnBoard();
  }

  function openSearchHit(id: string, trigger?: HTMLElement | null) {
    setProjectId("");
    setStatus("");
    setOwner("");
    openTask(id, trigger);
  }

  function go(next: View) {
    setView(next);
    if (next !== "board") setTaskId(null);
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

  const managementLinks = management.map(([id, label, Icon]) => <NavButton key={id} current={view === id} label={label} icon={<Icon size={16} aria-hidden="true" />} count={id === "agents" ? liveCount || undefined : undefined} onClick={() => { setManageOpen(false); go(id); }} />);

  return (
    <div className="app-root">
      {meta.demo ? <div className="demo-banner">示例数据 · 未连接真实 Paseo · 不会写入日常数据库</div> : null}
      <div className={meta.demo ? "shell with-banner" : "shell"}>
        <aside className="rail">
          <div className="brand">
            <h1>Folio</h1>
            <p>任务、流程和验收留在你这里。</p>
          </div>
          <nav className="nav" aria-label="主导航">
            <p className="rail-heading">工作</p>
            <NavButton current={view === "overview"} icon={<Inbox size={16} aria-hidden="true" />} label="总览" count={inboxCount || undefined} onClick={() => go("overview")} />
            <NavButton current={view === "board"} icon={<ListTodo size={16} aria-hidden="true" />} label="任务" onClick={showOnBoard} />
            <div className="manage-links"><p className="rail-heading">管理</p>{managementLinks}</div>
            <button type="button" className="nav-btn manage-toggle" ref={manageButton} aria-haspopup="dialog" aria-expanded={manageOpen} aria-current={management.some(([id]) => id === view) ? "page" : undefined} onClick={() => setManageOpen(true)}><span className="nav-label"><Settings2 size={16} aria-hidden="true"/>管理</span></button>
          </nav>
          <div className="rail-foot">
            <div>{humanName}</div>
          </div>
        </aside>
        <section className="main">
          <header className="topbar">
            <div className="search-wrap">
              <Search className="search-icon" size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                className="search"
                role="combobox"
                aria-label="搜索任务、说明、项目"
                aria-expanded={searchPanel}
                aria-controls="global-search-results"
                aria-autocomplete="list"
                aria-activedescendant={searchPanel && searchShown[searchActive] ? `search-opt-${searchShown[searchActive].id}` : undefined}
                placeholder="搜索任务、说明、项目"
                autoComplete="off"
                value={query}
                onChange={(event) => { setQuery(event.target.value); setSearchOpen(true); }}
                onFocus={() => setSearchOpen(true)}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { requestAnimationFrame(() => { composing.current = false; }); }}
                onKeyDown={onSearchKey}
              />
              {query ? (
                <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => { clearQuery(); searchRef.current?.focus(); }}>
                  <X size={14} aria-hidden="true" />
                </button>
              ) : <kbd className="search-kbd">/</kbd>}
              {searchPanel ? (
                <div id="global-search-results" role="listbox" aria-label="搜索结果" className="search-panel" onMouseDown={(event) => event.preventDefault()}>
                  <p className="visually-hidden" aria-live="polite">{searchReady ? `${searchHits.length} 条匹配` : "正在搜索"}</p>
                  {searchPhase === "error" && searchQuery === debouncedQuery.trim() ? <p className="search-status">{searchError ?? "搜索失败"} <button type="button" className="linkish" onClick={() => setSearchReload((value) => value + 1)}>重试</button></p> : null}
                  {!searchReady && !(searchPhase === "error" && searchQuery === debouncedQuery.trim()) ? <p className="search-status">正在搜索…</p> : null}
                  {searchReady && searchHits.length === 0 ? (
                    <div className="search-status">
                      <p>没有匹配的任务</p>
                      <button type="button" className="linkish" onClick={clearQuery}>清除搜索</button>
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
                      <span className="tiny">{task.projectName} · {task.ownerName}</span>
                    </button>
                  ))}
                  <button type="button" className="search-foot" onClick={showSearchOnBoard}>
                    在任务板查看{searchReady ? ` ${searchHits.length} 条` : ""}
                  </button>
                </div>
              ) : null}
            </div>
            <div className="topbar-actions">
              <Button type="button" variant="outline" onClick={() => setCreating("project")}>新建项目</Button>
              <Button type="button" onClick={() => setCreating("task")} disabled={projects.length === 0}>新建任务</Button>
              <Button type="button" variant="ghost" onClick={() => {
                void api.request("/api/auth/logout", { method: "POST" }).then(onExpired, onExpired);
            }}><LogOut size={16} aria-hidden="true" />退出</Button>
            </div>
          </header>
          <div className="content" ref={contentRef}>
            <ResourceError label="项目" resource={projectResource} />
            <ResourceError label="宿主机连接" resource={connectionResource} />
            {view === "overview" ? <ResourceError label="待办" resource={inboxResource} /> : null}
            {view === "overview" && needsTemplates ? <ResourceError label="流程模板" resource={templateResource} /> : null}
            {view === "board" || view === "agents" ? <ResourceError label="代理身份" resource={identityResource} /> : null}
            {view === "agents" ? <ResourceError label="令牌" resource={tokenResource} /> : null}
            {view === "overview" ? (
              <Overview
                projects={projects}
                templates={templates}
                templatesLoaded={templateResource.loaded}
                onEditingChange={setEditingProject}
                inbox={inbox}
                connections={connections}
                onOpenTask={openTask}
                onOpenProject={(id) => { setProjectId(id); setView("board"); setTaskId(null); }}
                onOpenStatus={openFilteredStatus}
                onOpenAgents={() => go("agents")}
                onProjectDeleted={(id) => { if (projectId === id) setProjectId(""); }}
                onChanged={() => setRevision((value) => value + 1)}
              />
            ) : null}
            {view === "board" && taskId ? (
              <TaskDetail
                key={taskId}
                taskId={taskId}
                projects={projects}
                identities={identities}
                connections={connections}
                humanName={humanName}
                revision={revision}
                onChanged={() => setRevision((value) => value + 1)}
                onClose={closeTask}
                onOpenTask={openTask}
              />
            ) : null}
            {view === "board" && !taskId ? (
              <Board
                tasks={boardTasks}
                projects={projects}
                identities={identities}
                projectId={projectId}
                status={status}
                owner={owner}
                query={query}
                mode={mode}
                activeId={taskId}
                phase={boardPhase}
                error={boardError}
                onProject={setProjectId}
                onStatus={setStatus}
                onOwner={setOwner}
                onMode={setMode}
                onOpen={openTask}
                onClearQuery={clearQuery}
                onClearFilters={clearFilters}
                onRetry={() => setTaskReload((value) => value + 1)}
              />
            ) : null}
            {view === "templates" ? <Templates connections={connections} onChanged={() => setRevision((value) => value + 1)} /> : null}
            {view === "events" ? <Events projects={projects} onOpenTask={openTask} /> : null}
            {view === "schedules" ? <Schedules connections={connections} /> : null}
            {view === "agents" ? <Agents connections={connections} identities={identities} tokens={tokens} onChange={() => setRevision((value) => value + 1)} /> : null}
          </div>
        </section>
      </div>
      <Dialog open={manageOpen} onOpenChange={setManageOpen} title="管理" description="选择要查看的管理页面" onCloseAutoFocus={(event) => { event.preventDefault(); manageButton.current?.focus(); }}>
        <nav className="manage-menu" aria-label="管理页面">{managementLinks}</nav><Button type="button" variant="ghost" onClick={() => setManageOpen(false)}>取消</Button>
      </Dialog>
      <Feedback />
      <CreateDialog
        kind={creating}
        projects={projects}
        templates={templates}
        templateResource={templateResource}
        connections={connections}
        identities={identities}
        humanName={humanName}
        onClose={() => setCreating(null)}
        onRefresh={() => setRevision((value) => value + 1)}
        onCreated={(id) => {
          notify(id ? "任务已创建" : "项目已创建");
          setCreating(null);
          setRevision((value) => value + 1);
          if (id) openTask(id);
        }}
      />
    </div>
  );
}

function ResourceError({ label, resource }: { label: string; resource: { error: string | null; retry: () => void } }) {
  if (!resource.error) return null;
  return <p className="note bad" role="status">{label}读取失败。{resource.error} <button type="button" className="linkish" onClick={resource.retry}>重试</button></p>;
}

function NavButton({ current, icon, label, short = label, count, onClick }: { current: boolean; icon: ReactNode; label: string; short?: string; count?: number; onClick: () => void }) {
  return (
    <button type="button" className="nav-btn" aria-label={label} aria-current={current ? "page" : undefined} onClick={onClick}>
      <span className="nav-label">{icon}<span className="nav-full">{label}</span><span className="nav-short">{short}</span></span>
      {count ? <span className="count">{count}</span> : null}
    </button>
  );
}

function CreateDialog({
  kind,
  projects,
  templates,
  templateResource,
  connections,
  identities,
  humanName,
  onClose,
  onRefresh,
  onCreated,
}: {
  kind: "project" | "task" | null;
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  templateResource: { loaded: boolean; error: string | null; retry: () => void };
  connections: ConnectionDto[];
  identities: AgentIdentityDto[];
  humanName: string;
  onClose: () => void;
  onRefresh: () => void;
  onCreated: (taskId?: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [projectChoice, setProjectChoice] = useState(projects[0]?.id ?? "");
  const [templateId, setTemplateId] = useState("");
  const [startNow, setStartNow] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [projectConnection, setProjectConnection] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [worktreeBase, setWorktreeBase] = useState("");
  const [cwdCatalog, setCwdCatalog] = useState<{ connectionId: string; projects: CatalogProject[]; error?: string }>({ connectionId: "", projects: [] });
  const catalogSeq = useRef(0);
  const opened = useRef<string | null>(null);

  useEffect(() => {
    if (kind !== "project") return;
    setWorktreeBase("");
  }, [kind]);

  useEffect(() => {
    const requested = projectConnection;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [] });
      return;
    }
    setCwdCatalog({ connectionId: requested, projects: [] });
    api.request<{ projects?: CatalogProject[]; workspaces?: Array<{ id?: string; cwd: string; title?: string | null }> }>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: catalogProjects(payload) });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: [], error: explainError(err) });
    });
  }, [projectConnection]);
  const cwdProjects = cwdCatalog.connectionId === projectConnection ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === projectConnection ? cwdCatalog.error : undefined;

  useEffect(() => {
    if (kind !== "task") {
      opened.current = null;
      return;
    }
    if (opened.current === "task") return;
    opened.current = "task";
    const first = projects[0]?.id ?? "";
    setProjectChoice(first);
    setTemplateId(projects.find((item) => item.id === first)?.defaultTemplateId ?? "");
    setStartNow(false);
    setCreatedId(null);
    setError(null);
    setSubmitting(false);
  }, [kind, projects]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const form = new FormData(event.currentTarget);
    setError(null);
    setSubmitting(true);
    try {
      if (kind === "project") {
        const template = String(form.get("defaultTemplateId") ?? "");
        const connection = String(form.get("defaultConnectionId") ?? "");
        await api.request("/api/projects", {
          method: "POST",
          body: JSON.stringify({
            name: form.get("name"),
            summary: form.get("summary"),
            defaultTemplateId: template || null,
            defaultConnectionId: connection || null,
            defaultCwd: form.get("defaultCwd") ?? "",
            worktreeBase: worktreeBase || null,
            maxConcurrency: Number(form.get("maxConcurrency") ?? 0),
          }),
        });
        onCreated();
        return;
      }
      if (createdId) {
        await api.request(`/api/tasks/${createdId}/start`, { method: "POST", body: "{}" });
        onCreated(createdId);
        return;
      }
      const ownerType = String(form.get("ownerType") ?? "human");
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: projectChoice,
          templateId: templateId || null,
          title: form.get("title"),
          description: form.get("description"),
          acceptanceCriteria: form.get("acceptanceCriteria"),
          nextAction: form.get("nextAction"),
          reviewerName: form.get("reviewerName") || humanName,
          ownerType,
          ownerName: form.get("ownerName") || humanName,
          ownerAgentKey: ownerType === "agent" ? form.get("ownerAgentKey") : undefined,
        }),
      });
      if (startNow && templateId) {
        try {
          await api.request(`/api/tasks/${created.task.id}/start`, { method: "POST", body: "{}" });
        } catch (err) {
          setCreatedId(created.task.id);
          onRefresh();
          setError(`任务已建立，但没有启动流程。${explainError(err)}`);
          return;
        }
      }
      onCreated(created.task.id);
    } catch (err) {
      setError(explainError(err));
    } finally {
      setSubmitting(false);
    }
  }

  const chosen = projects.find((item) => item.id === projectChoice);
  return (
    <Dialog open={kind !== null} onOpenChange={(open) => { if (!open) onClose(); }} title={kind === "project" ? "新建项目" : "新建任务"} description={kind === "task" ? "选了模板可以马上启动。没有人工门禁时，最后一段交付后直接完成。" : "并发 0 表示不限制同时运行的流程任务。"}>
      <form className="form-grid" onSubmit={submit}>
        {!templateResource.loaded && !templateResource.error ? <p className="tiny" role="status">正在读取流程模板…</p> : null}
        <ResourceError label="流程模板" resource={templateResource} />
        {kind === "project" ? (
          <>
            <Field label="名称"><input name="name" required /></Field>
            <Field label="简介"><input name="summary" /></Field>
            <Field label="默认模板">
              <select name="defaultTemplateId" defaultValue="">
                <option value="">不设</option>
                {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label="默认 Paseo 连接">
              <select name="defaultConnectionId" value={projectConnection} onChange={(event) => setProjectConnection(event.target.value)}>
                <option value="">不设</option>
                {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            <Field label="绑定 Paseo 项目" hint="选填">
              <select aria-label="绑定 Paseo 项目" value={cwdProjects.find((item) => item.rootPath === defaultCwd)?.id ?? ""} onChange={(event) => {
                const id = event.target.value;
                if (!id) {
                  if (cwdProjects.some((item) => item.rootPath === defaultCwd)) setDefaultCwd("");
                  return;
                }
                const project = cwdProjects.find((item) => item.id === id);
                if (project) setDefaultCwd(project.rootPath);
              }}>
                <option value="">不绑定</option>
                {cwdProjects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
              </select>
            </Field>
            <Field label="默认工作目录" hint="可手工修改">
              <input name="defaultCwd" value={defaultCwd} onChange={(event) => setDefaultCwd(event.target.value)} />
            </Field>
            {catalogError ? <p className="note bad">{catalogError}</p> : null}
            <WorktreeBaseField connectionId={projectConnection} cwd={defaultCwd} value={worktreeBase} onChange={setWorktreeBase} />
            <Field label="最大并发数"><input name="maxConcurrency" type="number" min={0} max={100} defaultValue={0} /></Field>
          </>
        ) : (
          <>
            <Field label="项目">
              <select value={projectChoice} onChange={(event) => {
                const next = event.target.value;
                setProjectChoice(next);
                setTemplateId(projects.find((item) => item.id === next)?.defaultTemplateId ?? "");
              }}>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </Field>
            <Field label="流程模板">
              <select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                <option value="">无流程模板</option>
                {templateId && !templates.some((item) => item.id === templateId) ? (
                  <option value={templateId}>{templateResource.loaded ? "项目默认模板不可用" : "正在读取项目默认模板…"}</option>
                ) : null}
                {templates.map((item) => <option key={item.id} value={item.id}>{item.name}{chosen?.defaultTemplateId === item.id ? "（项目默认）" : ""}</option>)}
              </select>
            </Field>
            <label className="tiny"><input type="checkbox" checked={startNow} disabled={!templateId} onChange={(event) => setStartNow(event.target.checked)} /> 创建后立即启动流程</label>
            <Field label="标题"><input name="title" required /></Field>
            <Field label="说明"><textarea name="description" /></Field>
            <Field label="下一步"><input name="nextAction" /></Field>
            <Field label="验收标准"><textarea name="acceptanceCriteria" /></Field>
            <Field label="验收人"><input name="reviewerName" defaultValue={humanName} /></Field>
            <div className="split">
              <Field label="负责人类型">
                <select name="ownerType" defaultValue="human">
                  <option value="human">人</option>
                  <option value="agent">代理身份</option>
                </select>
              </Field>
              <Field label="人名"><input name="ownerName" defaultValue={humanName} /></Field>
            </div>
            {identities.length > 0 ? (
              <Field label="若负责人是代理">
                <select name="ownerAgentKey" defaultValue={identities[0]?.agentKey}>
                  {identities.map((identity) => <option key={identity.agentKey} value={identity.agentKey}>{identity.displayName}</option>)}
                </select>
              </Field>
            ) : <p className="tiny">还没有代理身份。可以先记在人身上。</p>}
          </>
        )}
        {error ? <p className="note bad">{error}</p> : null}
        <div className="detail-actions">
          <Button type="submit" disabled={submitting}>{createdId ? "重试启动流程" : "保存"}</Button>
          {createdId ? <Button type="button" variant="outline" onClick={() => onCreated(createdId)}>打开任务</Button> : null}
        </div>
      </form>
    </Dialog>
  );
}
