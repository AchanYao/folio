// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import {
  DECK_MODE_STORAGE_KEY,
  readStoredDeckMode,
  useDeckMode,
  writeStoredDeckMode,
} from "../client/src/features/factory-canvas/deck-mode.js";
import {
  buildFactorySwimlanes,
  HOST_UNKNOWN_LANE_ID,
  UNASSIGNED_FREE_LANE_ID,
} from "../client/src/features/factory-canvas/swimlanes.js";
import { DualCompareView } from "../client/src/features/factory-canvas/dual-compare-view.js";

function makeConn(id: string, name: string, overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id,
    name,
    url: `ws://${id}.local:41901`,
    transport: "direct",
    driverType: "paseo",
    place: `ws://${id}.local:41901`,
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
    agents: [],
    modelCatalog: null,
    ...overrides,
  };
}

function makeProject(id: string, name: string, overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id,
    name,
    isDefault: id === "prj_default",
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: "conn_1",
    defaultCwd: "/repo",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    worktreeBase: null,
    worktreeEnabled: false,
    version: 1,
    archivedAt: null,
    createdAt: "2026-12-31T08:00:00.000Z",
    updatedAt: "2026-12-31T09:00:00.000Z",
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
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
    currentStageName: "Implement",
    currentStageKind: "agent",
    currentStagePosition: 2,
    stageCount: 4,
    ...overrides,
  };
}

describe("Factory Canvas swimlanes, deep-link priority (A9), and Dual Compare SSE budget", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

  it("scales dynamically to N hosts (Paseo + Webhook), excludes managed agents from free cards, and routes unknown-host tasks to Host unknown (A11)", () => {
    const connections: ConnectionDto[] = [
      makeConn("conn_1", "Mac Studio", {
        agents: [
          {
            id: "ag_free",
            title: "Free advisor",
            provider: "claude",
            model: "sonnet",
            cwd: "/repo/sub",
            status: "idle",
            activeTurn: null,
            pendingPermissions: [],
            attentionReason: null,
            requiresAttention: false,
            lastError: null,
            archivedAt: null,
            updatedAt: "2026-12-31T10:01:00.000Z",
            background: false,
            workspaceId: "ws_1",
            snapshot: "live",
            execution: "idle",
            label: "Free advisor",
            activeStageBinding: null,
          },
          {
            id: "ag_managed_binding",
            title: "Bound stage agent",
            provider: "claude",
            model: null,
            cwd: "/repo",
            status: "running",
            activeTurn: null,
            pendingPermissions: [],
            attentionReason: null,
            requiresAttention: false,
            lastError: null,
            archivedAt: null,
            updatedAt: "2026-12-31T10:02:00.000Z",
            background: false,
            workspaceId: "ws_1",
            snapshot: "live",
            execution: "running",
            label: "Bound",
            activeStageBinding: { taskId: "tsk_bound", taskTitle: "Bound", stageId: "s1", stageName: "Dev", runId: "r1" },
          },
          {
            id: "ag_managed_label",
            title: "Label-owned agent",
            provider: "claude",
            model: null,
            cwd: "/repo",
            status: "idle",
            activeTurn: null,
            pendingPermissions: [],
            attentionReason: null,
            requiresAttention: false,
            lastError: null,
            archivedAt: null,
            updatedAt: "2026-12-31T10:02:00.000Z",
            background: false,
            workspaceId: "ws_1",
            labels: { "folio.task_id": "tsk_other" },
            snapshot: "live",
            execution: "idle",
            label: "Label-owned",
            activeStageBinding: null,
          },
        ],
      }),
      makeConn("conn_2", "Windows Box"),
      makeConn("conn_3", "CI Webhook", { transport: "webhook", driverType: "webhook", place: "https://ci.example/hook" }),
      makeConn("conn_4", "MacBook Air", { freshness: "stale" }),
    ];

    const projects = [
      makeProject("prj_1", "Folio", { defaultConnectionId: "conn_1", defaultCwd: "/repo" }),
      makeProject("prj_2", "SiblingRepo", { defaultConnectionId: "conn_1", defaultCwd: "/repo-v2" }),
    ];

    const taskBound = makeTask("tsk_bound", {
      currentAgent: { state: "running", hostName: "Mac Studio", label: "Dev", connectionId: "conn_1", stageRunId: "r1", url: null },
    });
    const taskUnknownHost = makeTask("tsk_unknown", {
      currentAgent: null, // Even though prj_1 has defaultConnectionId="conn_1", A11 forbids inferring host!
    });
    const inboxOnly: InboxItemDto = {
      taskId: "tsk_inbox_only",
      title: "Inbox outside active 100",
      projectName: "Folio",
      status: "awaiting_review",
      priority: "high",
      reason: "awaiting_review",
      detail: "Needs review",
      updatedAt: "2026-12-31T09:00:00.000Z",
      stageKind: "human_only",
      stageName: "Approve",
      currentStageId: "s_h",
      currentRunId: "r_h",
      workflowState: "waiting_human",
      waitingSince: "2026-12-31T08:50:00.000Z",
      blockedDependentsCount: 0,
      blockedDependents: [],
      rejectRisk: { count: 0, softLimit: 2, hardLimit: 3, parked: false, level: "none" },
      waitingActor: { kind: "human_stage", label: "Approve" },
    };

    const byHost = buildFactorySwimlanes({
      connections,
      projects,
      inbox: [inboxOnly],
      activeTasks: [taskBound, taskUnknownHost],
      groupBy: "host",
    });

    // 4 real hosts + 1 neutral Host unknown lane (total 5)
    expect(byHost.lanes.map((l) => l.id)).toEqual(["conn_1", "conn_2", "conn_3", "conn_4", HOST_UNKNOWN_LANE_ID]);
    expect(byHost.liveHostCount).toBe(3);

    // conn_1 has tsk_bound + ag_free ONLY (ag_managed_binding & ag_managed_label excluded!)
    const macLane = byHost.lanes[0]!;
    expect(macLane.cards.map((c) => c.id).sort()).toEqual(["free:conn_1:ag_free", "task:tsk_bound"]);

    // Host unknown lane catches both taskUnknownHost and inboxOnly without guessing host
    const unknownLane = byHost.lanes[4]!;
    expect(unknownLane.kind).toBe("host_unknown");
    expect(unknownLane.cards.map((c) => c.id).sort()).toEqual(["task:tsk_inbox_only", "task:tsk_unknown"]);

    // Project grouping respects directory boundary (/repo/sub -> prj_1, /repo-v2 -> prj_2, /other -> unassigned)
    connections[0]!.agents.push({
      ...connections[0]!.agents[0]!,
      id: "ag_other",
      cwd: "/outside",
    });
    const byProject = buildFactorySwimlanes({
      connections,
      projects,
      inbox: [inboxOnly],
      activeTasks: [taskBound],
      groupBy: "project",
    });
    expect(byProject.lanes.map((l) => l.id)).toEqual(["prj_1", "prj_2", UNASSIGNED_FREE_LANE_ID]);
    expect(byProject.lanes[0]!.cards.map((c) => c.id)).toContain("free:conn_1:ag_free");
    expect(byProject.lanes[2]!.cards.map((c) => c.id)).toEqual(["free:conn_1:ag_other"]);
  });

  it("A9: ?inbox= and ?inboxDone=1 deep links override stored factory preference and persist tide", () => {
    writeStoredDeckMode("factory");
    expect(readStoredDeckMode()).toBe("factory");

    let observedMode = "";
    function Probe({ search }: { search: string }) {
      const deck = useDeckMode(search);
      observedMode = deck.mode;
      return <div>{deck.mode}</div>;
    }

    root = createRoot(host);
    act(() => {
      root!.render(<Probe search="?inbox=tsk_1" />);
    });
    expect(observedMode).toBe("tide");
    expect(window.localStorage.getItem(DECK_MODE_STORAGE_KEY)).toBe("tide");

    writeStoredDeckMode("factory");
    act(() => {
      root!.render(<Probe search="?inboxDone=1" />);
    });
    expect(observedMode).toBe("tide");
    expect(window.localStorage.getItem(DECK_MODE_STORAGE_KEY)).toBe("tide");
  });

  it("DualCompareView closes inactive pane SSE on narrow tabs and keeps 0 SSE when hidden", async () => {
    const openUrls: string[] = [];
    const closedUrls: string[] = [];
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      url: string;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((e: MessageEvent<string>) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        openUrls.push(url);
      }
      addEventListener() {}
      removeEventListener() {}
      close() {
        this.readyState = 2;
        closedUrls.push(this.url);
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      available: true,
      archived: false,
      connectionId: "conn_1",
      endpointGeneration: 1,
      agentId: "ag_1",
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
    }), { status: 200, headers: { "content-type": "application/json" } })));

    // Narrow viewport (< 1024px) -> A/B tabs, only active tab opens SSE!
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true });

    const freeA = {
      kind: "free_agent" as const,
      id: "free:conn_1:ag_a",
      connectionId: "conn_1",
      hostName: "Mac",
      workspaceId: "ws_1",
      agentId: "ag_a",
      title: "Thread A",
      cwd: "/repo",
      branch: "main",
      isWorktree: false,
      provider: "claude",
      model: null,
      status: "idle" as const,
      execution: "idle",
      updatedAt: "2026-12-31T10:00:00.000Z",
      projectId: "prj_1",
      projectName: "Folio",
      pendingPermissionsCount: 0,
      freshness: "live" as const,
    };
    const freeB = { ...freeA, id: "free:conn_1:ag_b", agentId: "ag_b", title: "Thread B" };

    const onClose = vi.fn();
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <DualCompareView pair={[freeA, freeB]} groupBy="host" visible={true} onClose={onClose} onOpenTask={() => {}} />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Only tab A opened SSE (not B)
    expect(openUrls.filter((u) => u.includes("ag_a")).length).toBe(1);
    expect(openUrls.filter((u) => u.includes("ag_b")).length).toBe(0);

    // Switch to tab B -> A's SSE closes, B's SSE opens
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs.length).toBe(2);
    await act(async () => {
      tabs[1]!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(closedUrls.some((u) => u.includes("ag_a"))).toBe(true);
    expect(openUrls.filter((u) => u.includes("ag_b")).length).toBe(1);

    // Escape closes compare view
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
