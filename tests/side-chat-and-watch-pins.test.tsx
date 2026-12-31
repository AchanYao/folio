// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentViewDto, ConnectionDto } from "../shared/dto/connection.js";
import type { TaskDto } from "../shared/dto/task.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { buildSideChatTargetGroups } from "../client/src/features/side-chat/side-chat-targets.js";
import { SideChatPane } from "../client/src/features/side-chat/side-chat-pane.js";
import {
  useResolvedWatchPins,
  useWatchPins,
  WATCH_PINS_STORAGE_KEY,
} from "../client/src/features/side-chat/watch-pins-store.js";
import { WatchPinsStrip } from "../client/src/features/side-chat/watch-pins-strip.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";

function makeAgent(id: string, overrides: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    id,
    title: `Agent ${id}`,
    provider: "claude",
    model: "sonnet",
    cwd: "/repo",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: null,
    updatedAt: "2026-12-31T10:00:00.000Z",
    background: false,
    workspaceId: "ws_1",
    snapshot: "live",
    execution: "idle",
    label: `Agent ${id}`,
    activeStageBinding: null,
    ...overrides,
  };
}

function makeConn(id: string, name: string, agents: AgentViewDto[], overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id,
    name,
    url: `ws://${id}:41901`,
    transport: "direct",
    driverType: "paseo",
    place: `ws://${id}:41901`,
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2026-12-31T10:00:00.000Z",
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

function makeTask(id: string, overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title: `Task ${id}`,
    description: "",
    status: "in_progress",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "User",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-12-31T08:00:00.000Z",
    updatedAt: "2026-12-31T10:00:00.000Z",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageName: "Dev",
    currentAgent: { state: "running", hostName: "Mac", label: "Dev", connectionId: "conn_1", stageRunId: "run_1", url: null },
    ...overrides,
  };
}

describe("Side Chat (INV-3, A6, A7, A8) & Watch Pins (AC5, A12)", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    window.localStorage.clear();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    vi.restoreAllMocks();
  });

  it("A6 & INV-SC-NO-SELF: excludes self, activeStageBinding, folio.task_id label, archived/closed, and webhook hosts", () => {
    const connections: ConnectionDto[] = [
      makeConn("conn_1", "Mac", [
        makeAgent("ag_main", { workspaceId: "ws_1" }),
        makeAgent("ag_same_ws", { workspaceId: "ws_1" }),
        makeAgent("ag_bound", { workspaceId: "ws_1", activeStageBinding: { taskId: "tsk_x", taskTitle: "X", stageId: "s", stageName: "S", runId: "r" } }),
        makeAgent("ag_labeled", { workspaceId: "ws_1", labels: { "folio.task_id": "tsk_y" } }),
        makeAgent("ag_archived", { workspaceId: "ws_1", archivedAt: "2026-12-31T09:00:00.000Z" }),
        makeAgent("ag_closed", { workspaceId: "ws_1", status: "closed" }),
        makeAgent("ag_other_ws", { workspaceId: "ws_2", cwd: "/other" }),
      ]),
      makeConn("conn_hook", "Webhook", [makeAgent("ag_hook")], { driverType: "webhook", transport: "webhook" }),
    ];
    const activeTasks: TaskDto[] = [
      makeTask("tsk_main"),
      makeTask("tsk_peer"),
      makeTask("tsk_other_proj", { projectId: "prj_2", projectName: "Other" }),
      makeTask("tsk_no_agent", { currentAgent: null }),
    ];

    const groups = buildSideChatTargetGroups({
      connections,
      activeTasks,
      mainContext: {
        kind: "task",
        taskId: "tsk_main",
        projectId: "prj_1",
        connectionId: "conn_1",
        workspaceId: "ws_1",
        cwd: "/repo",
        agentId: "ag_main",
      },
    });

    expect(groups.sameWorkspaceFree.map((t) => t.agentId)).toEqual(["ag_same_ws"]);
    expect(groups.sameProjectTasks.map((t) => t.taskId)).toEqual(["tsk_peer"]);
    expect(groups.otherLiveFree.map((t) => t.agentId)).toEqual(["ag_other_ws"]);
    expect(groups.all.some((t) => t.key.includes("ag_main"))).toBe(false);
    expect(groups.all.some((t) => t.key.includes("ag_bound"))).toBe(false);
    expect(groups.all.some((t) => t.key.includes("ag_labeled"))).toBe(false);
    expect(groups.all.some((t) => t.key.includes("tsk_main"))).toBe(false);
  });

  it("A2 write fence: 409 agent_owned_by_task removes optimistic row, switches to read-only banner, and resets on mainScopeKey change", async () => {
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/timeline")) {
        return new Response(JSON.stringify({
          available: true,
          archived: false,
          connectionId: "conn_1",
          endpointGeneration: 1,
          agentId: "ag_free",
          epoch: "ep_1",
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: null,
          endCursor: { epoch: "ep_1", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          gap: false,
          staleCursor: false,
          reset: false,
          retirements: [],
          entries: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/messages") && init?.method === "POST") {
        return new Response(JSON.stringify({
          error: {
            code: "agent_owned_by_task",
            message: "Owned by managed task",
            details: { taskId: "tsk_owner", taskTitle: "Owner Task", runId: "run_9" },
          },
        }), { status: 409, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const connections = [makeConn("conn_1", "Mac", [makeAgent("ag_free", { workspaceId: "ws_1" })])];
    const onOpenTask = vi.fn();

    function Harness({ scopeKey }: { scopeKey: string }) {
      return (
        <LanguageProvider>
          <SideChatPane
            open={true}
            mainScopeKey={scopeKey}
            mainContext={{ kind: "task", taskId: scopeKey, projectId: "prj_1", connectionId: "conn_1", workspaceId: "ws_1", cwd: "/repo", agentId: "ag_main" }}
            connections={connections}
            activeTasks={[]}
            visible={true}
            onClose={() => {}}
            onBringToMain={() => {}}
            onOpenTask={onOpenTask}
          />
        </LanguageProvider>
      );
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(<Harness scopeKey="task:tsk_1" />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const textarea = host.querySelector<HTMLTextAreaElement>(".sc-composer-input")!;
    expect(textarea).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Hello free agent");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = host.querySelector<HTMLFormElement>(".sc-composer-form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Fence banner rendered, textarea disabled, no lingering optimistic local row
    const banner = host.querySelector('[data-sidechat-fence="owned_by_task"]');
    expect(banner).toBeTruthy();
    expect(host.querySelector(".sheet-chat-local")).toBeNull();
    expect(textarea.disabled).toBe(true);

    // Clicking "Go to task" navigates to owner task
    const goBtn = banner!.querySelector("button")!;
    act(() => { goBtn.click(); });
    expect(onOpenTask).toHaveBeenCalledWith("tsk_owner");

    // INV-SC-ISOLATION: Changing mainScopeKey clears draft and resets state
    await act(async () => {
      root!.render(<Harness scopeKey="task:tsk_2" />);
    });
    expect(host.querySelector<HTMLTextAreaElement>(".sc-composer-input")?.value ?? "").toBe("");
  });

  it("A8 consume-once: switching tabs and remounting ActivityPanel never duplicates an inserted side-chat quote", async () => {
    function TabHarness() {
      const [tab, setTab] = useState<"activity" | "files">("activity");
      const [pending, setPending] = useState<{ text: string; tick: number } | null>({ text: "> Side chat conclusion", tick: 1 });
      return (
        <LanguageProvider>
          <button type="button" data-switch onClick={() => setTab((t) => (t === "activity" ? "files" : "activity"))}>switch</button>
          {tab === "activity" ? (
            <ActivityPanel
              key="tsk_1"
              taskId="tsk_1"
              comments={[]}
              onChanged={() => {}}
              externalInsertDraft={pending}
              onExternalInsertConsumed={(tick) => setPending((cur) => (cur && cur.tick === tick ? null : cur))}
            />
          ) : <div data-files>files</div>}
        </LanguageProvider>
      );
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(<TabHarness />);
    });

    const getVal = () => host.querySelector<HTMLTextAreaElement>("textarea")?.value ?? "";
    expect(getVal()).toContain("> Side chat conclusion");

    // Switch away to files and back to activity (remounts ActivityPanel)
    const btn = host.querySelector<HTMLButtonElement>("[data-switch]")!;
    await act(async () => { btn.click(); });
    expect(host.querySelector("[data-files]")).toBeTruthy();
    await act(async () => { btn.click(); });

    // Consumed draft must NOT be re-inserted on remount!
    expect(getVal()).toBe("");
  });

  it("AC5 & A12: WatchPins enforces max 2, stores only taskId+pinnedAt, hides on narrow viewports, and caps missing-pin GET to once per generation", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("tsk_missing_404")) {
        return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), { status: 404 });
      }
      return new Response(JSON.stringify({
        task: makeTask("tsk_missing_live", { title: "Fetched live task" }),
        stages: [],
        runs: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });

    let pinApi!: ReturnType<typeof useWatchPins>;
    function PinHarness({ gen, enabled }: { gen: number; enabled: boolean }) {
      const model = useWatchPins();
      pinApi = model;
      const resolved = useResolvedWatchPins({
        pins: model.pins,
        inbox: [],
        activeTasks: [],
        activeTasksLoaded: true,
        activeTasksGen: gen,
        currentTaskId: "tsk_current",
        enabled,
        onPrune: model.unpin,
        onExpired: () => {},
      });
      return (
        <LanguageProvider>
          <WatchPinsStrip pins={resolved} onOpenTask={() => {}} onUnpin={model.unpin} />
        </LanguageProvider>
      );
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(<PinHarness gen={1} enabled={true} />);
    });

    // Pin 2 tasks; 3rd must be rejected without evicting existing 2
    act(() => {
      expect(pinApi.togglePin("tsk_missing_live")).toBe(true);
      expect(pinApi.togglePin("tsk_missing_404")).toBe(true);
      expect(pinApi.togglePin("tsk_third_rejected")).toBe(false);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Storage contains only {taskId, pinnedAt}, and 404 pin was auto-pruned
    const stored = JSON.parse(window.localStorage.getItem(WATCH_PINS_STORAGE_KEY) || "[]");
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0]).sort()).toEqual(["pinnedAt", "taskId"]);
    expect(stored[0].taskId).toBe("tsk_missing_live");

    // A12: Rerendering with same activeTasksGen=1 must NOT re-fetch tsk_missing_live!
    const countAfterGen1 = fetchedUrls.filter((u) => u.includes("tsk_missing_live")).length;
    expect(countAfterGen1).toBe(1);
    await act(async () => {
      root!.render(<PinHarness gen={1} enabled={true} />);
    });
    expect(fetchedUrls.filter((u) => u.includes("tsk_missing_live")).length).toBe(1);

    // Strip renders the surviving pin on desktop
    expect(host.querySelector('[data-watch-pin-id="tsk_missing_live"]')).toBeTruthy();

    // Narrow viewport (<1024px) renders ZERO watch pins strip
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      root!.render(<PinHarness gen={1} enabled={false} />);
    });
    expect(host.querySelector("[data-watch-pins-strip]")).toBeNull();
  });
});
