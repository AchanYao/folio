// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkspaceSummaryDto } from "../shared/dto/workspace-controls.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import {
  matchWorkspaceByCwd,
  projectLiveFreeSessions,
} from "../client/src/lib/free-sessions.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { SINGLE_KEY_STORAGE_KEY } from "../client/src/lib/shortcuts.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeAgent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({
      id: "agt_1",
      title: "paseo-scratch 对话",
      provider: "claude",
      model: "claude-sonnet-4.5",
      cwd: "/Users/dev/code/paseo-scratch",
      workspaceId: "ws_scratch",
      branch: "main",
      status: "idle",
      updatedAt: "2027-01-01T10:00:00.000Z",
      ...patch,
    }),
    snapshot: "live",
    execution: "idle",
    label: "空闲",
    activeStageBinding: null,
    linkedTask: null,
    paseoUrl: null,
    ...extra,
  };
}

function makeConnection(patch: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id: "con_mac",
    name: "Mac 本机",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    driverType: "paseo",
    place: "local",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2027-01-01T10:00:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    modelCatalog: null,
    ...patch,
  };
}

function makeProject(id = "prj_1"): ProjectDto {
  return {
    id,
    name: "Folio",
    summary: "",
    isDefault: true,
    defaultTemplateId: null,
    defaultConnectionId: "con_mac",
    defaultCwd: "/Users/dev/code/antou",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    worktreeEnabled: true,
    worktreeBase: null,
    version: 0,
    createdAt: "2027-01-01T08:00:00.000Z",
    updatedAt: "2027-01-01T08:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
  };
}

function makeTask(id: string, title: string, overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title,
    description: "",
    nextAction: "",
    acceptanceCriteria: "",
    priority: "medium",
    status: "in_progress",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    workflowState: "running",
    currentStageId: "stg_1",
    currentStageName: "开发实现",
    currentStageKind: "agent",
    currentStagePosition: 1,
    stageCount: 3,
    currentRunId: "run_1",
    currentRunUnreconciled: false,
    templateId: null,
    reuseStageAgent: true,
    worktreeEnabled: null,
    worktreeBase: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    linkCount: 0,
    createdAt: "2027-01-01T08:00:00.000Z",
    updatedAt: "2027-01-01T10:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<WorkspaceSummaryDto> = {}): WorkspaceSummaryDto {
  return {
    id: "ws_scratch",
    connectionId: "con_mac",
    connectionName: "Mac 本机",
    projectId: null,
    projectName: null,
    projectRootPath: "/Users/dev/code/paseo-scratch",
    workspaceDirectory: "/Users/dev/code/paseo-scratch",
    workspaceKind: "directory",
    name: "paseo-scratch",
    title: "paseo-scratch",
    branch: "main",
    baseBranch: null,
    status: "idle",
    activityAt: "2027-01-01T10:00:00.000Z",
    updatedAt: "2027-01-01T10:00:00.000Z",
    archivedAt: null,
    agentCount: 2,
    runningCount: 1,
    managedTasks: [],
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function dispatchKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

describe("unified free session projection & cwd workspace matching", () => {
  it("excludes stage-bound, labeled, archived, subagent, background, offline, and webhook sessions and sorts across 4 tiers", () => {
    const connections: ConnectionDto[] = [
      makeConnection({
        id: "con_mac",
        name: "Mac 本机",
        agents: [
          makeAgent({ id: "agt_idle", title: "空闲会话", updatedAt: "2027-01-01T10:20:00.000Z", status: "idle" }, { execution: "idle" }),
          makeAgent({ id: "agt_replied", title: "刚回复会话", updatedAt: "2027-01-01T10:25:00.000Z", status: "idle" }, { execution: "finished_turn" }),
          makeAgent({ id: "agt_run", title: "运行中会话", updatedAt: "2027-01-01T10:15:00.000Z", status: "running" }, { execution: "running" }),
          makeAgent({ id: "agt_perm", title: "待权限会话", updatedAt: "2027-01-01T10:05:00.000Z", status: "idle", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "Bash", description: null }] }, { execution: "permission" }),
          makeAgent({ id: "agt_err", title: "出错会话", updatedAt: "2027-01-01T10:10:00.000Z", status: "error" }, { execution: "error" }),
          makeAgent({ id: "agt_resumable", title: "可恢复对话", updatedAt: "2027-01-01T10:50:00.000Z", status: "closed", resumable: true }, { execution: "closed" }),
          makeAgent({ id: "agt_closed_nonresumable", title: "不可恢复", status: "closed", resumable: false }, { execution: "closed" }),
          makeAgent({ id: "agt_fallback_title", title: null, cwd: "/Users/dev/code/paseo-scratch", updatedAt: "2027-01-01T09:00:00.000Z" }),
          // Excluded sessions:
          makeAgent({ id: "excl_archived", archivedAt: "2027-01-01T09:00:00.000Z" }),
          makeAgent({ id: "excl_stage_binding" }, { activeStageBinding: { taskId: "tsk_1", taskTitle: "Task", stageId: "stg_1", stageName: "Dev", runId: "run_1" } }),
          makeAgent({ id: "excl_linked_stage" }, { linkedTask: { taskId: "tsk_2", taskTitle: "Task 2", kind: "stage" } }),
          makeAgent({ id: "excl_label", labels: { "folio.task_id": "tsk_3" } }),
          makeAgent({ id: "excl_subagent", parentAgentId: "agt_run" }),
          makeAgent({ id: "excl_background", background: true }),
        ],
      }),
      makeConnection({ id: "con_offline", name: "Offline", freshness: "stale", agents: [makeAgent({ id: "excl_offline" })] }),
      makeConnection({ id: "con_webhook", name: "Webhook", driverType: "webhook", freshness: "live", agents: [makeAgent({ id: "excl_webhook" })] }),
    ];

    const activeOnly = projectLiveFreeSessions(connections);
    expect(activeOnly.map((s) => s.id)).toEqual([
      "agt_err",
      "agt_perm",
      "agt_run",
      "agt_replied",
      "agt_idle",
      "agt_fallback_title",
    ]);
    expect(activeOnly.find((s) => s.id === "agt_idle")?.badgeTone).toBeNull();
    expect(activeOnly.find((s) => s.id === "agt_replied")?.badgeTone).toBe("success");
    expect(activeOnly.find((s) => s.id === "agt_perm")?.badgeTone).toBe("danger");
    expect(activeOnly.find((s) => s.id === "agt_run")?.badgeTone).toBe("primary");
    expect(activeOnly.find((s) => s.id === "agt_fallback_title")?.title).toBe("paseo-scratch");

    const withResumable = projectLiveFreeSessions(connections, { includeResumable: true });
    expect(withResumable.at(-1)).toMatchObject({ id: "agt_resumable", tier: 4, state: "resumable", badgeTone: "neutral" });
    expect(withResumable.some((s) => s.id === "agt_closed_nonresumable")).toBe(false);
  });

  it("matches fallback workspace by normalized cwd with exact > prefix and active > archived priority", () => {
    const workspaces: WorkspaceSummaryDto[] = [
      makeWorkspace({ id: "ws_root", workspaceDirectory: "/repo", projectRootPath: "/repo" }),
      makeWorkspace({ id: "ws_pkg", workspaceDirectory: "/repo/packages", projectRootPath: "/repo" }),
      makeWorkspace({ id: "ws_archived_exact", workspaceDirectory: "/repo/packages/web", archivedAt: "2027-01-01T00:00:00.000Z" }),
      makeWorkspace({ id: "ws_win", workspaceDirectory: "D:\\Work\\Bridge\\" }),
    ];
    expect(matchWorkspaceByCwd(workspaces, "/repo/packages/web")?.id).toBe("ws_pkg");
    expect(matchWorkspaceByCwd(workspaces, "/repo/packages")?.id).toBe("ws_pkg");
    expect(matchWorkspaceByCwd(workspaces, "/repo2/app")).toBeNull();
    expect(matchWorkspaceByCwd(workspaces, "d:/work/bridge/src")?.id).toBe("ws_win");
  });
});

describe("Overview RecentSessionsBand, SessionDrawer, and dual-track Cmd+K", () => {
  async function mountFullApp({
    path = "/",
    connections,
    tasks = [makeTask("tsk_1", "重构自由会话路由")],
    workspacesByHost = { con_mac: [makeWorkspace()] } as Record<string, WorkspaceSummaryDto[]>,
    recentWorkspaces = [makeWorkspace()],
    inbox = [] as unknown[],
  }: {
    path?: string;
    connections: ConnectionDto[];
    tasks?: TaskDto[];
    workspacesByHost?: Record<string, WorkspaceSummaryDto[]>;
    recentWorkspaces?: WorkspaceSummaryDto[];
    inbox?: unknown[];
  }) {
    const urls: string[] = [];
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    window.history.replaceState(null, "", path);
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    Object.defineProperty(navigator, "userAgentData", { value: undefined, configurable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(raw);
      const parsed = new URL(raw, "http://127.0.0.1");
      if (parsed.pathname === "/api/meta") return Response.json({ demo: false, authRequired: false });
      if (parsed.pathname === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: false });
      if (parsed.pathname === "/api/projects") return Response.json({ projects: [makeProject()] });
      if (parsed.pathname === "/api/task-types") return Response.json({ taskTypes: [] });
      if (parsed.pathname === "/api/inbox") return Response.json({ items: inbox });
      if (parsed.pathname === "/api/templates") return Response.json({ templates: [] });
      if (parsed.pathname === "/api/schedules") return Response.json({ hosts: [] });
      if (parsed.pathname === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
      if (parsed.pathname === "/api/settings/dispatch") return Response.json({ enabled: true, version: 0, updatedAt: null });
      if (parsed.pathname === "/api/connections") {
        const includeClosed = parsed.searchParams.get("includeClosedAgents") !== "false";
        const filtered = connections.map((c) => ({
          ...c,
          agents: includeClosed ? c.agents : c.agents.filter((a) => a.status !== "closed"),
        }));
        return Response.json({ connections: filtered });
      }
      if (parsed.pathname === "/api/workspaces/recent") {
        return Response.json({ workspaces: recentWorkspaces, degradedConnections: [] });
      }
      const hostWsMatch = parsed.pathname.match(/^\/api\/connections\/([^/]+)\/workspaces$/);
      if (hostWsMatch) {
        const cid = decodeURIComponent(hostWsMatch[1]!);
        return Response.json({
          connectionId: cid,
          connectionName: cid,
          workspaces: workspacesByHost[cid] ?? [],
          hostFeatures: {},
        });
      }
      const wsDetailMatch = parsed.pathname.match(/^\/api\/connections\/([^/]+)\/workspaces\/([^/]+)$/);
      if (wsDetailMatch) {
        const cid = decodeURIComponent(wsDetailMatch[1]!);
        const wid = decodeURIComponent(wsDetailMatch[2]!);
        return Response.json({
          connectionId: cid,
          connectionName: "Mac 本机",
          endpointGeneration: 1,
          workspace: makeWorkspace({ id: wid, connectionId: cid }),
          agents: [],
          managedTaskOwner: null,
          hostFeatures: {},
        });
      }
      if (parsed.pathname === "/api/tasks") {
        const q = (parsed.searchParams.get("q") ?? "").trim().toLowerCase();
        const hits = q ? tasks.filter((item) => item.title.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)) : tasks;
        return Response.json({ tasks: hits, total: hits.length, hasMore: false });
      }
      const taskDetailMatch = parsed.pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskDetailMatch) {
        const id = decodeURIComponent(taskDetailMatch[1]!);
        const task = tasks.find((item) => item.id === id) ?? makeTask(id, `Task ${id}`);
        return Response.json({
          task,
          acceptanceAction: null,
          artifacts: [],
          activity: [],
          associations: [],
          dispatches: [],
          stages: [],
          runs: [],
          comments: [],
          commentStageIds: [],
          attachments: [],
          links: [],
          currentWorkspace: null,
          costSummary: null,
          stageStopReason: null,
        });
      }
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<App />));
    await act(async () => { await Promise.resolve(); });
    return { host, urls };
  }

  it("renders RecentSessionsBand with 8-row cap, multi-host pills, resumable toggle, lazy workspace mode, and 1-click navigation (plus cwd fallback)", async () => {
    const macAgents: AgentViewDto[] = [
      // Stage-bound agent must NEVER appear in RecentSessionsBand
      makeAgent({ id: "agt_stage_hidden", title: "后台 Folio 任务", status: "running", updatedAt: "2027-01-01T11:00:00.000Z" }, { execution: "running", activeStageBinding: { taskId: "tsk_9", taskTitle: "Task 9", stageId: "stg_1", stageName: "Dev", runId: "run_9" } }),
      makeAgent({ id: "agt_top", title: "paseo-scratch 当前自由对话", workspaceId: "ws_scratch", status: "idle", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "Run", description: null }], updatedAt: "2027-01-01T10:59:00.000Z" }, { execution: "permission" }),
      makeAgent({ id: "agt_no_ws", title: "缺失 workspaceId 会话", workspaceId: null, cwd: "/Users/dev/code/paseo-scratch/sub", status: "idle", updatedAt: "2027-01-01T10:58:00.000Z" }),
      ...Array.from({ length: 7 }, (_, i) => makeAgent({
        id: `agt_mac_${i}`,
        title: `Mac 自由会话 ${i}`,
        workspaceId: `ws_mac_${i}`,
        updatedAt: `2027-01-01T10:${String(40 - i).padStart(2, "0")}:00.000Z`,
      })),
      makeAgent({ id: "agt_closed_ok", title: "昨日可恢复对话", workspaceId: "ws_scratch", status: "closed", resumable: true, updatedAt: "2027-01-01T08:00:00.000Z" }, { execution: "closed" }),
    ];
    const winAgents: AgentViewDto[] = [
      makeAgent({ id: "agt_win_1", title: "Windows 断线重连分析", workspaceId: "ws_win_1", cwd: "D:/work/paseo-bridge", branch: "fix/backoff", status: "running", updatedAt: "2027-01-01T10:55:00.000Z" }, { execution: "running" }),
    ];
    const connections = [
      makeConnection({ id: "con_mac", name: "Local Mac", agents: macAgents }),
      makeConnection({ id: "con_win", name: "Windows Host", agents: winAgents }),
    ];

    const { host, urls } = await mountFullApp({ connections });
    await vi.waitFor(() => expect(host.querySelector("#overview-recent-sessions")).not.toBeNull());

    // Zero /api/workspaces/recent RPC on initial load!
    expect(urls.some((u) => u.startsWith("/api/workspaces/recent"))).toBe(false);
    // Stage-bound agent is excluded
    expect(host.querySelector('[data-session-id="agt_stage_hidden"]')).toBeNull();
    // 10 active free sessions total -> 8 visible by default + expand button showing remaining 2
    const rows = host.querySelectorAll("#overview-recent-sessions .session-stream-row");
    expect(rows).toHaveLength(8);
    expect(rows[0]?.getAttribute("data-session-id")).toBe("agt_top");
    expect(rows[0]?.textContent).toContain("待权限");
    // Idle row has NO badge
    const idleRow = host.querySelector('#overview-recent-sessions [data-session-id="agt_no_ws"]')!;
    expect(idleRow.querySelector(".ui-badge")).toBeNull();

    // Expand all shows all 10
    const expandBtn = host.querySelector<HTMLButtonElement>(".session-expand-row")!;
    expect(expandBtn.textContent).toContain("2");
    await act(async () => expandBtn.click());
    expect(host.querySelectorAll("#overview-recent-sessions .session-stream-row")).toHaveLength(10);

    // Multi-host filter pills shown (>=2 live hosts) and filter correctly
    const winPill = host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-host-filter="con_win"]')!;
    expect(winPill).not.toBeNull();
    await act(async () => winPill.click());
    expect(host.querySelectorAll("#overview-recent-sessions .session-stream-row")).toHaveLength(1);
    expect(host.querySelector("#overview-recent-sessions .session-stream-row")?.getAttribute("data-session-id")).toBe("agt_win_1");

    // Back to All + toggle resumable -> requests includeClosedAgents=true and shows Tier 4 resumable row
    await act(async () => host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-host-filter="all"]')!.click());
    const resumableChk = host.querySelector<HTMLInputElement>('#overview-recent-sessions input[type="checkbox"]')!;
    await act(async () => resumableChk.click());
    await vi.waitFor(() => {
      expect(urls.some((u) => u.includes("includeClosedAgents=true"))).toBe(true);
      expect(host.querySelector('#overview-recent-sessions [data-session-id="agt_closed_ok"]')).not.toBeNull();
    });

    // Switch to Workspaces mode lazily fetches /api/workspaces/recent?limit=12
    const wsModeBtn = [...host.querySelectorAll<HTMLButtonElement>("#overview-recent-sessions .seg button")].find((b) => b.textContent === "按工作区")!;
    await act(async () => wsModeBtn.click());
    await vi.waitFor(() => {
      expect(urls.some((u) => u === "/api/workspaces/recent?limit=12")).toBe(true);
      expect(host.querySelector("#overview-recent-sessions .ws-recent-row")).not.toBeNull();
    });

    // Switch back to Chats and click session missing workspaceId -> resolves via /api/connections/con_mac/workspaces
    const chatsModeBtn = [...host.querySelectorAll<HTMLButtonElement>("#overview-recent-sessions .seg button")].find((b) => b.textContent === "对话")!;
    await act(async () => chatsModeBtn.click());
    await act(async () => host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-session-id="agt_no_ws"]')!.click());
    await vi.waitFor(() => {
      expect(urls.some((u) => u.startsWith("/api/connections/con_mac/workspaces?"))).toBe(true);
      expect(window.location.pathname).toBe("/workspaces/con_mac/ws_scratch");
      expect(window.location.search).toContain("agent=agt_no_ws");
    });
  });

  it("opens SessionDrawer via Cmd+B even with single-key off, filters sessions & tasks, and closes only drawer on single-layer Esc", async () => {
    localStorage.setItem(SINGLE_KEY_STORAGE_KEY, "off");
    const connections = [
      makeConnection({
        id: "con_mac",
        name: "Mac 本机",
        agents: [
          makeAgent({ id: "agt_alpha", title: "Alpha 自由会话", workspaceId: "ws_alpha", status: "running", updatedAt: "2027-01-01T10:30:00.000Z" }, { execution: "running" }),
          makeAgent({ id: "agt_beta", title: "Beta 排查会话", workspaceId: "ws_beta", status: "idle", updatedAt: "2027-01-01T10:20:00.000Z" }),
        ],
      }),
    ];

    const { host } = await mountFullApp({
      path: "/tasks",
      connections,
      tasks: [makeTask("tsk_live_1", "重构自由会话界面")],
    });
    await vi.waitFor(() => expect(host.querySelector(".hz-sessions-trigger")).not.toBeNull());
    const trigger = host.querySelector<HTMLButtonElement>(".hz-sessions-trigger")!;
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Meta+b");

    // Cmd+B opens drawer even when WCAG single-key shortcuts are off
    dispatchKey(document.body, "b", { metaKey: true });
    await vi.waitFor(() => expect(host.querySelector(".session-drawer")).not.toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // Single live host -> no host filter pills
    expect(host.querySelector(".session-drawer .host-pill")).toBeNull();
    // Both free sessions and active tasks appear
    await vi.waitFor(() => {
      expect(host.querySelector('.session-drawer [data-drawer-session="agt_alpha"]')).not.toBeNull();
      expect(host.querySelector('.session-drawer [data-drawer-task="tsk_live_1"]')).not.toBeNull();
    });

    // Instant filter narrows sessions
    const filterInput = host.querySelector<HTMLInputElement>(".drawer-search-input")!;
    setInputValue(filterInput, "Beta");
    expect(host.querySelector('.session-drawer [data-drawer-session="agt_alpha"]')).toBeNull();
    expect(host.querySelector('.session-drawer [data-drawer-session="agt_beta"]')).not.toBeNull();

    // IME composing Escape does NOT close drawer
    filterInput.focus();
    dispatchKey(filterInput, "Escape", { isComposing: true });
    expect(host.querySelector(".session-drawer")).not.toBeNull();

    // Normal Escape inside filter input closes ONLY the drawer, preserves /tasks route, and restores focus to trigger
    dispatchKey(filterInput, "Escape");
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector(".session-drawer")).toBeNull();
    expect(window.location.pathname).toBe("/tasks");
    expect(document.activeElement).toBe(trigger);

    // Reopen drawer and click session -> direct 1-click navigation
    await act(async () => trigger.click());
    await vi.waitFor(() => expect(host.querySelector('.session-drawer [data-drawer-session="agt_beta"]')).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>('.session-drawer [data-drawer-session="agt_beta"]')!.click());
    expect(window.location.pathname).toBe("/workspaces/con_mac/ws_beta");
    expect(window.location.search).toContain("agent=agt_beta");
  });

  it("supports Cmd+K empty-state recent chats (Enter to jump), pointermove guard, and dual-track search with continuous keyboard nav", async () => {
    const connections = [
      makeConnection({
        id: "con_mac",
        name: "Mac 本机",
        agents: [
          makeAgent({ id: "agt_first", title: "首条自由会话", workspaceId: "ws_1", branch: "feat/alpha", status: "running", updatedAt: "2027-01-01T10:50:00.000Z" }, { execution: "running" }),
          makeAgent({ id: "agt_second", title: "次条自由会话", workspaceId: "ws_2", branch: "main", status: "idle", updatedAt: "2027-01-01T10:40:00.000Z" }),
        ],
      }),
    ];
    const { host } = await mountFullApp({
      path: "/",
      connections,
      tasks: [makeTask("tsk_hit_1", "首条匹配任务")],
    });
    await vi.waitFor(() => expect(host.querySelector("#overview-recent-sessions")).not.toBeNull());

    // Open Cmd+K with empty query -> shows recent active chats, first row active by default
    dispatchKey(document.body, "k", { metaKey: true });
    const modal = host.querySelector<HTMLElement>(".cmd-modal")!;
    expect(modal).not.toBeNull();
    const firstOpt = modal.querySelector<HTMLButtonElement>("#search-session-opt-agt_first")!;
    const secondOpt = modal.querySelector<HTMLButtonElement>("#search-session-opt-agt_second")!;
    expect(firstOpt.getAttribute("data-active")).toBe("true");

    // Stationary pointer guard: mouseover/mouseenter before pointermove does NOT hijack default active item
    act(() => { secondOpt.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(firstOpt.getAttribute("data-active")).toBe("true");
    // After pointermove, mouseover/mouseenter DOES update active item
    act(() => { modal.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); });
    act(() => { secondOpt.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(secondOpt.getAttribute("data-active")).toBe("true");

    // Type query matching BOTH free session & Folio task -> both sections render, ArrowDown moves from session to task, Enter opens task
    const input = modal.querySelector<HTMLInputElement>("input.search")!;
    setInputValue(input, "首条");
    await vi.waitFor(() => {
      expect(modal.querySelector("#search-session-opt-agt_first")).not.toBeNull();
      expect(modal.querySelector("#search-opt-tsk_hit_1")).not.toBeNull();
    });
    expect(modal.querySelector("#search-session-opt-agt_first")?.getAttribute("data-active")).toBe("true");
    expect(modal.querySelector("#search-session-opt-agt_first mark.hl")?.textContent).toBe("首条");

    // ArrowDown moves cleanly from Free Session to Folio Task
    dispatchKey(input, "ArrowDown");
    expect(modal.querySelector("#search-opt-tsk_hit_1")?.getAttribute("data-active")).toBe("true");
    // ArrowUp returns to Free Session and Enter jumps directly to workspace with agentId!
    dispatchKey(input, "ArrowUp");
    dispatchKey(input, "Enter");
    expect(window.location.pathname).toBe("/workspaces/con_mac/ws_1");
    expect(window.location.search).toContain("agent=agt_first");
  });

  it("shows actionable toast when fallback workspace cannot be matched and shows offline empty state without fabricating live sessions", async () => {
    const connections = [
      makeConnection({
        id: "con_mac",
        name: "Mac 本机",
        agents: [
          makeAgent({ id: "agt_orphan", title: "孤儿自由会话", workspaceId: null, cwd: "/unmatched/dir" }),
        ],
      }),
    ];
    const { host } = await mountFullApp({
      path: "/",
      connections,
      workspacesByHost: { con_mac: [] },
    });
    await vi.waitFor(() => expect(host.querySelector('#overview-recent-sessions [data-session-id="agt_orphan"]')).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-session-id="agt_orphan"]')!.click());
    await vi.waitFor(() => {
      expect(document.querySelector(".feedback")?.textContent).toContain("孤儿自由会话");
      expect(document.querySelector(".feedback")?.textContent).toContain("管理宿主机");
    });

    // Offline host state
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    const offlineMount = await mountFullApp({
      path: "/",
      connections: [makeConnection({ id: "con_off", name: "Offline Mac", freshness: "stale", agents: [makeAgent({ id: "agt_stale" })] })],
    });
    await vi.waitFor(() => expect(offlineMount.host.querySelector("#overview-recent-sessions")).not.toBeNull());
    expect(offlineMount.host.querySelector("#overview-recent-sessions")?.textContent).toContain("暂无在线 Paseo 宿主机");
    expect(offlineMount.host.querySelector('[data-session-id="agt_stale"]')).toBeNull();
  });

  it("closes only SessionDrawer on Esc when TaskDossierDrawer is open underneath, and closes SessionDrawer when Manage popover opens", async () => {
    window.innerWidth = 900;
    const connections = [
      makeConnection({
        id: "con_mac",
        name: "Mac 本机",
        agents: [makeAgent({ id: "agt_1", title: "活跃会话", workspaceId: "ws_1" })],
      }),
    ];
    const { host } = await mountFullApp({
      path: "/tasks/tsk_1",
      connections,
      tasks: [makeTask("tsk_1", "详情任务")],
    });
    await vi.waitFor(() => expect(host.querySelector('[data-dossier-toggle="true"]')).not.toBeNull());

    // Open TaskDossierDrawer, then open SessionDrawer on top via Cmd+B
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
    await vi.waitFor(() => expect(host.querySelector(".dossier-pane")).not.toBeNull());
    dispatchKey(document.body, "b", { metaKey: true });
    await vi.waitFor(() => expect(host.querySelector(".session-drawer")).not.toBeNull());

    // Single Esc must close ONLY SessionDrawer and leave TaskDossierDrawer open
    dispatchKey(host.querySelector(".drawer-search-input")!, "Escape");
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector(".session-drawer")).toBeNull();
    expect(host.querySelector(".dossier-pane")).not.toBeNull();

    // Reopen SessionDrawer, then click Manage -> SessionDrawer closes so Manage popover is unoccluded
    dispatchKey(document.body, "b", { metaKey: true });
    await vi.waitFor(() => expect(host.querySelector(".session-drawer")).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
    expect(host.querySelector(".session-drawer")).toBeNull();
    expect(host.querySelector(".hz-popover.manage-pop")).not.toBeNull();
    window.innerWidth = 1440;
  });

  it("cancels an in-flight fallback workspace lookup when a direct session click happens first", async () => {
    let resolveWorkspaces: ((value: Response) => void) | null = null;
    const connections = [
      makeConnection({
        id: "con_mac",
        name: "Local Mac",
        agents: [
          makeAgent({ id: "agt_slow_no_ws", title: "延迟解析会话", workspaceId: null, cwd: "/Users/dev/code/paseo-scratch", updatedAt: "2027-01-01T10:59:00.000Z" }),
          makeAgent({ id: "agt_fast_direct", title: "直达会话", workspaceId: "ws_fast", updatedAt: "2027-01-01T10:58:00.000Z" }),
        ],
      }),
    ];
    const { host } = await mountFullApp({ path: "/", connections });
    await vi.waitFor(() => expect(host.querySelector('#overview-recent-sessions [data-session-id="agt_slow_no_ws"]')).not.toBeNull());

    const baseFetch = globalThis.fetch as unknown as ReturnType<typeof vi.fn<typeof fetch>>;
    const originalImpl = baseFetch.getMockImplementation()!;
    baseFetch.mockImplementation((input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(raw, "http://127.0.0.1").pathname === "/api/connections/con_mac/workspaces") {
        return new Promise<Response>((resolve) => { resolveWorkspaces = resolve; });
      }
      return originalImpl(input, init);
    });

    await act(async () => host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-session-id="agt_slow_no_ws"]')!.click());
    await vi.waitFor(() => expect(resolveWorkspaces).not.toBeNull());

    // Direct click while fallback lookup is still pending must supersede it
    await act(async () => host.querySelector<HTMLButtonElement>('#overview-recent-sessions [data-session-id="agt_fast_direct"]')!.click());
    expect(window.location.pathname).toBe("/workspaces/con_mac/ws_fast");
    expect(window.location.search).toContain("agent=agt_fast_direct");

    // Late resolution of the superseded lookup must NOT overwrite the active route
    await act(async () => {
      resolveWorkspaces!(Response.json({
        connectionId: "con_mac",
        connectionName: "Local Mac",
        workspaces: [makeWorkspace({ id: "ws_scratch" })],
        hostFeatures: {},
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(window.location.pathname).toBe("/workspaces/con_mac/ws_fast");
    expect(window.location.search).toContain("agent=agt_fast_direct");
  });
});
