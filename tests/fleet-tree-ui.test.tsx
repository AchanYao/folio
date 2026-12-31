// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentViewDto, ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { Agents } from "../client/src/views/agents.js";
import { AppShell } from "../client/src/features/shell/app-shell.js";
import { api } from "../client/src/lib/api.js";
import { LanguageProvider, LanguageSelect, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;

const zeroCounts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"];

const projectsFixture: ProjectDto[] = [
  {
    id: "pro_default",
    name: "Default Inbox",
    isDefault: true,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    counts: zeroCounts,
  },
  {
    id: "pro_folio",
    name: "Folio App",
    isDefault: false,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: "con_main",
    defaultCwd: "/work/folio",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    counts: zeroCounts,
  },
];

function agentView(overrides: Partial<AgentViewDto> & { id: string }): AgentViewDto {
  const base = sampleAgent(overrides);
  return {
    ...base,
    snapshot: overrides.snapshot ?? "live",
    execution: overrides.execution ?? (base.status === "running" ? "running" : "idle"),
    label: overrides.label ?? "正在执行",
    parentAgentId: overrides.parentAgentId ?? base.labels?.["paseo.parent-agent-id"] ?? null,
    parentServerId: overrides.parentServerId ?? base.labels?.["paseo.parent-server-id"] ?? null,
    contextUsedTokens: overrides.contextUsedTokens ?? base.lastUsage?.contextWindowUsedTokens ?? null,
    contextMaxTokens: overrides.contextMaxTokens ?? base.lastUsage?.contextWindowMaxTokens ?? null,
    pendingPermissionCount: overrides.pendingPermissionCount ?? base.pendingPermissions.length,
    branch: overrides.branch ?? null,
    isWorktree: overrides.isWorktree ?? false,
    paseoUrl: overrides.paseoUrl ?? null,
    activeStageBinding: overrides.activeStageBinding ?? null,
    linkedTask: overrides.linkedTask ?? null,
  };
}

function liveConnection(agents: AgentViewDto[], overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id: "con_main",
    name: "Mac Studio",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    place: "ws://127.0.0.1:6767/ws",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2026-12-22T00:05:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents,
    modelCatalog: null,
    ...overrides,
  };
}

function findButton(label: string, within: ParentNode = document.body): HTMLButtonElement | undefined {
  return [...within.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === label);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Fleet Tree UI and Promote Session dialog", () => {
  it("renders nested parent->child->grandchild fleet tree, supports filtering, activity preview, and 1-click promote", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.csrf = "csrf_token";

    const coord = agentView({
      id: "agt_coord",
      title: "Sprint Coordinator",
      status: "running",
      execution: "running",
      model: "gpt-5",
      cwd: "/work/folio",
      contextUsedTokens: 24_000,
      contextMaxTokens: 200_000,
      linkedTask: { taskId: "tsk_existing", taskTitle: "Sprint Epic", kind: "association" },
    });
    const worker = agentView({
      id: "agt_worker",
      title: "Fleet UI Builder",
      status: "running",
      execution: "running",
      model: "gemini-2.5-pro",
      cwd: "/work/folio/worktree-1",
      branch: "feat/fleet-tree",
      isWorktree: true,
      parentAgentId: "agt_coord",
    });
    const grandchild = agentView({
      id: "agt_grand",
      title: "Permission Check Worker",
      status: "idle",
      execution: "permission",
      pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Run build", description: null }],
      pendingPermissionCount: 1,
      parentAgentId: "agt_worker",
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/connections/con_main/agents/agt_worker/activity?limit=8") {
        return Response.json({
          connectionId: "con_main",
          agentId: "agt_worker",
          freshness: "live",
          entries: [
            { role: "user", text: "Build the fleet tree", at: "2026-12-22T00:01:00.000Z" },
            { role: "assistant", text: "Fleet tree component is ready.", at: "2026-12-22T00:02:00.000Z" },
          ],
          truncated: false,
          observedAt: "2026-12-22T00:02:00.000Z",
        });
      }
      if (url === "/api/tasks" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { title: string; projectId: string };
        return Response.json({ task: { id: "tsk_promoted", title: body.title, projectId: body.projectId } }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_promoted/associations" && init?.method === "POST") {
        return Response.json({ association: { id: "asc_1", taskId: "tsk_promoted" } }, { status: 201 });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const onOpenTask = vi.fn();
    const onChange = vi.fn();

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <LanguageSelect />
          <Agents
            connections={[liveConnection([coord, worker, grandchild])]}
            tokens={[]}
            projects={projectsFixture}
            onChange={onChange}
            onOpenTask={onOpenTask}
          />
        </LanguageProvider>,
      );
    });

    // Defaults to Fleet tree when hierarchy exists
    const tree = container.querySelector('[role="tree"]');
    expect(tree).not.toBeNull();
    expect(container.querySelector('[data-agent-id="agt_coord"] [data-agent-id="agt_worker"] [data-agent-id="agt_grand"]')).not.toBeNull();
    expect(container.textContent).toContain("feat/fleet-tree");
    expect(container.textContent).toContain("24k/200k");
    expect(container.textContent).toContain("1 待权限");

    // Clicking linked task chip calls onOpenTask
    const linkedChip = findButton("Sprint Epic", container)!;
    expect(linkedChip).toBeDefined();
    await act(async () => linkedChip.click());
    expect(onOpenTask).toHaveBeenCalledWith("tsk_existing");

    // Filter to attention -> grandchild remains visible with ancestor path preserved
    const attentionFilter = findButton("待关注 (1)", container)!;
    await act(async () => attentionFilter.click());
    expect(container.querySelector('[data-agent-id="agt_grand"]')).not.toBeNull();
    expect(container.querySelector('[data-agent-id="agt_coord"]')).not.toBeNull();

    // Reset filter to all
    await act(async () => findButton("全部 (3)", container)!.click());

    // On-demand activity preview on worker
    const workerRow = container.querySelector<HTMLElement>('[data-agent-id="agt_worker"] > .fleet-row')!;
    const activityBtn = findButton("动态", workerRow)!;
    await act(async () => activityBtn.click());
    expect(container.textContent).toContain("Fleet tree component is ready.");

    // Open Promote dialog for worker (pre-fills matched Folio App project + activity snippet!)
    const promoteBtn = findButton("转正为任务", workerRow)!;
    await act(async () => promoteBtn.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const projectSelect = dialog.querySelector<HTMLSelectElement>('select[name="promoteProjectId"]')!;
    const titleInput = dialog.querySelector<HTMLInputElement>('input[name="promoteTitle"]')!;
    const descArea = dialog.querySelector<HTMLTextAreaElement>('textarea[name="promoteDescription"]')!;
    expect(projectSelect.value).toBe("pro_folio");
    expect(titleInput.value).toBe("Fleet UI Builder");
    expect(descArea.value).toContain("agt_worker");
    expect(descArea.value).toContain("agt_coord");
    expect(descArea.value).toContain("Fleet tree component is ready.");

    // Submit promote -> POST /api/tasks + POST /api/tasks/:id/associations
    const form = dialog.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onChange).toHaveBeenCalled();
    const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(postCalls.map(([url]) => url)).toEqual(["/api/tasks", "/api/tasks/tsk_promoted/associations"]);

    // Switch to English -> no Chinese leaks in UI chrome
    const langSelect = container.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      langSelect.value = "en";
      langSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("Fleet tree");
    expect(container.textContent).toContain("Promote to task");
    expect(container.textContent).not.toMatch(/编排树|转正为任务|待权限/);
  });

  it("shows honest stale banner on disconnected host and disables live session binding in promote dialog", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.csrf = "csrf_token";

    const staleParent = agentView({
      id: "agt_stale_p",
      title: "Offline Coord",
      status: "running",
      snapshot: "stale",
      execution: "unconfirmed",
      label: "快照已过期，执行是否还在无法确认",
    });
    const staleChild = agentView({
      id: "agt_stale_c",
      title: "Offline Worker",
      status: "running",
      snapshot: "stale",
      execution: "unconfirmed",
      label: "快照已过期，执行是否还在无法确认",
      parentAgentId: "agt_stale_p",
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/tasks" && init?.method === "POST") {
        return Response.json({ task: { id: "tsk_offline", title: "Offline Worker" } }, { status: 201 });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <Agents
            connections={[liveConnection([staleParent, staleChild], { connection: "disconnected", subscription: "none", freshness: "stale" })]}
            tokens={[]}
            projects={projectsFixture}
            onChange={() => {}}
          />
        </LanguageProvider>,
      );
    });

    expect(container.querySelector(".fleet-stale-banner")?.textContent).toContain("运行中会话状态无法确认");
    expect(container.textContent).toContain("快照已过期，执行是否还在无法确认");
    // Must not claim 2 running or offer live activity button while disconnected
    expect(findButton("运行中 (0)", container)).toBeDefined();
    expect(findButton("动态", container)).toBeUndefined();

    // Promote works without attempting live association
    const childRow = container.querySelector<HTMLElement>('[data-agent-id="agt_stale_c"] > .fleet-row')!;
    await act(async () => findButton("转正为任务", childRow)!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const bindCheckbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(bindCheckbox.disabled).toBe(true);
    expect(bindCheckbox.checked).toBe(false);
    expect(dialog.textContent).toContain("宿主机当前离线");

    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(postCalls.map(([url]) => url)).toEqual(["/api/tasks"]);
  });

  it("closes inline activity preview and disables live binding dynamically if the host goes stale while open", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.csrf = "csrf_token";

    const worker = agentView({ id: "agt_live", title: "Live Worker", status: "running", execution: "running" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/activity?limit=8")) {
        return Response.json({
          connectionId: "con_main",
          agentId: "agt_live",
          freshness: "live",
          entries: [{ role: "assistant", text: "Live output line", at: "2026-12-22T00:02:00.000Z" }],
          truncated: false,
          observedAt: "2026-12-22T00:02:00.000Z",
        });
      }
      return Response.json({});
    }));

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const renderWith = (conn: ConnectionDto) => act(async () => {
      root!.render(
        <LanguageProvider>
          <Agents connections={[conn]} tokens={[]} projects={projectsFixture} onChange={() => {}} />
        </LanguageProvider>,
      );
    });

    await renderWith(liveConnection([worker]));
    await act(async () => findButton("动态", container)!.click());
    expect(container.textContent).toContain("Live output line");

    // Open promote dialog while live -> bind checkbox is enabled & checked
    await act(async () => findButton("转正为任务", container)!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const bindBox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(bindBox.disabled).toBe(false);
    expect(bindBox.checked).toBe(true);

    // Host disconnects mid-dialog -> activity panel closes & bind checkbox becomes disabled with stale hint
    const staleWorker = { ...worker, snapshot: "stale" as const, execution: "unconfirmed" };
    await renderWith(liveConnection([staleWorker], { connection: "disconnected", subscription: "none", freshness: "stale" }));
    expect(container.querySelector(".fleet-activity-panel")).toBeNull();
    expect(bindBox.disabled).toBe(true);
    expect(bindBox.checked).toBe(false);
    expect(dialog.textContent).toContain("宿主机当前离线");
  });

  it("truncates promoted session title to the 160-char server limit and enforces maxLength=160", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    api.csrf = "csrf_token";

    const longTitle = "x".repeat(180);
    const worker = agentView({ id: "agt_long", title: longTitle, status: "running", execution: "running" });

    let submittedTitle: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/tasks" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { title: string; projectId: string };
        submittedTitle = body.title;
        return Response.json({ task: { id: "tsk_long", title: body.title, projectId: body.projectId } }, { status: 201 });
      }
      if (url === "/api/tasks/tsk_long/associations" && init?.method === "POST") {
        return Response.json({ association: { id: "asc_long", taskId: "tsk_long" } }, { status: 201 });
      }
      return Response.json({});
    }));

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <Agents connections={[liveConnection([worker])]} tokens={[]} projects={projectsFixture} onChange={() => {}} />
        </LanguageProvider>,
      );
    });

    await act(async () => findButton("转正为任务", container)!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const titleInput = dialog.querySelector<HTMLInputElement>('input[name="promoteTitle"]')!;
    expect(titleInput.maxLength).toBe(160);
    expect(titleInput.value).toHaveLength(160);
    expect(titleInput.value).toBe("x".repeat(160));

    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(submittedTitle).toBe("x".repeat(160));
  });

  it("uses warning tone for finished_turn-only attention and danger tone when permission or error exists in the horizon hosts popover", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const finishedOnlyHost = liveConnection(
      [agentView({ id: "agt_fin", status: "idle", execution: "finished_turn" })],
      { id: "con_fin", name: "Finished Host" },
    );
    const permHost = liveConnection(
      [
        agentView({ id: "agt_fin_2", status: "idle", execution: "finished_turn" }),
        agentView({
          id: "agt_perm",
          status: "idle",
          execution: "permission",
          pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Run", description: null }],
          pendingPermissionCount: 1,
        }),
      ],
      { id: "con_perm", name: "Permission Host" },
    );
    const errHost = liveConnection(
      [agentView({ id: "agt_err", status: "error", execution: "error" })],
      { id: "con_err", name: "Error Host" },
    );

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <AppShell
            demo={false}
            view="overview"
            inboxCount={0}
            connections={[finishedOnlyHost, permHost, errHost]}
            onGo={() => {}}
            onOpenShare={() => {}}
            onShowTasks={() => {}}
            onOpenPending={() => {}}
            authRequired={false}
            onExpired={() => {}}
            onOpenSearch={() => {}}
            platform="other"
            search={null}
            contentRef={{ current: null }}
            extra={null}
          >
            <div>body</div>
          </AppShell>
        </LanguageProvider>,
      );
    });
    await act(async () => container.querySelector<HTMLButtonElement>(".host-capsule")!.click());

    const rows = [...container.querySelectorAll<HTMLElement>(".hz-popover .plain-row")];
    const chipKindFor = (hostName: string) => {
      const row = rows.find((el) => el.textContent?.includes(hostName))!;
      const chip = [...row.querySelectorAll<HTMLElement>(".chip")].find((el) => el.textContent?.includes("待关注"))!;
      return chip.dataset.kind;
    };

    expect(chipKindFor("Finished Host")).toBe("awaiting_delivery");
    expect(chipKindFor("Permission Host")).toBe("permission");
    expect(chipKindFor("Error Host")).toBe("permission");
  });
});
