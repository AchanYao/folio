// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ChatEntry } from "../shared/dto/stage-chat.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import {
  DEFAULT_SHEET_LENS,
  SHEET_LENS_STORAGE_KEY,
  SheetLensProvider,
  isSheetLens,
  readStoredSheetLens,
  useSheetLens,
  writeStoredSheetLens,
} from "../client/src/lib/sheet-lens.js";
import { AppShell } from "../client/src/features/shell/app-shell.js";
import { TaskDetail, type InboxDetailBridge } from "../client/src/views/detail.js";
import { supportsTaskWorkspaceTerminal } from "../client/src/views/detail/detail-brief-section.js";
import { buildSheetFeed, groupChatBlocks } from "../client/src/views/detail/sheet/sheet-feed.js";
import { filterSheetBlocksByLens, hasAgentChatHistory, isStageSelectable } from "../client/src/views/detail/sheet/sheet-lens-filter.js";
import { SheetProcessGroupRow } from "../client/src/views/detail/sheet/sheet-chat-entry.js";
import { WorkspaceSheetView } from "../client/src/views/workspace/workspace-sheet.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

let root: Root | null = null;

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  window.dispatchEvent(new Event("resize"));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeProject(): ProjectDto {
  return {
    id: "prj_1",
    name: "Folio",
    isDefault: false,
    summary: "",
    defaultCwd: "/work/folio",
    defaultConnectionId: null,
    defaultTemplateId: null,
    defaultModelCandidates: [],
    worktreeEnabled: false,
    worktreeBase: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as ProjectDto;
}

function makeStage(id: string, name: string, position: number, status: TaskStageDto["status"], kind: TaskStageDto["kind"] = "agent"): TaskStageDto {
  return {
    id,
    taskId: "tsk_lens",
    sourceStageId: null,
    position,
    name,
    kind,
    promptTemplate: "",
    connectionId: kind === "agent" ? "con_1" : null,
    cwd: "/work/folio",
    provider: kind === "agent" ? "codex" : null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: false,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: false,
    allowAgentDispatch: false,
    hostWeight: null,
    resourceClaims: [],
    timeoutSeconds: null,
    timeoutEscalation: null,
    status,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeRun(id: string, stageId: string, overrides: Partial<StageRunDto> = {}): StageRunDto {
  return {
    id,
    taskId: "tsk_lens",
    taskStageId: stageId,
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_live",
    paseoAgentTitle: "Live Agent",
    paseoWorkspaceId: "ws_1",
    paseoAgentUrl: null,
    paseoEndpointGeneration: 1,
    driverType: "paseo",
    provider: "codex",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/folio",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: "2026-12-01T00:00:00.000Z",
    finishedAt: null,
    updatedAt: "2026-12-01T00:00:00.000Z",
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<DetailPayload> = {}): DetailPayload {
  const stg0 = makeStage("stg_0", "调研", 0, "delivered", "agent");
  const stg1 = makeStage("stg_1", "开发", 1, "active", "agent");
  const stg2 = makeStage("stg_2", "发布", 2, "pending", "agent");
  const run0 = makeRun("run_0", stg0.id, { status: "delivered", paseoAgentId: "agt_old", deliverySummary: "完成调研" });
  const run1 = makeRun("run_1", stg1.id, { status: "waiting_human", paseoAgentId: "agt_live" });
  const task: TaskDto = {
    id: "tsk_lens",
    projectId: "prj_1",
    projectName: "Folio",
    title: "三态视角联调任务",
    description: "任务档案说明文本",
    status: "awaiting_review",
    priority: "medium",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "Owner",
    nextAction: "",
    acceptanceCriteria: "- 验收项 A",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: "tpl_1",
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: stg1.id,
    currentRunId: run1.id,
    workflowState: "waiting_human",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
  };
  return {
    task,
    acceptanceAction: { kind: "approve_final_stage", stageId: stg1.id, expectedRunId: run1.id },
    acceptanceChecklist: [
      { itemKey: "crit_a", index: 1, text: "验收项 A", checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null },
    ],
    acceptanceChecklistRevision: 1,
    artifacts: [{ id: "art_1", taskId: task.id, label: "设计稿", href: "https://example.com/spec", createdBy: "Owner", createdAt: task.createdAt }],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stg0, stg1, stg2],
    archivedStages: [],
    runs: [run0, run1],
    comments: [
      {
        id: "cmt_1",
        taskId: task.id,
        seq: 1,
        ref: "#C1",
        stageRunId: run1.id,
        actorType: "human",
        actorName: "Owner",
        body: "这是普通评论内容",
        createdAt: "2026-12-01T00:05:00.000Z",
        kind: "note",
        status: null,
        scope: "task",
        scopeStageId: null,
        summary: "这是普通评论内容",
        items: [],
        parentCommentId: null,
        targetItemId: null,
        resolvedBy: null,
        resolvedAt: null,
        resolvedByCommentId: null,
        supersededByCommentId: null,
      },
    ],
    commentStageIds: [stg1.id],
    attachments: [],
    links: [],
    childProgress: { total: 2, done: 1, open: 1, closed: 0, byStatus: { backlog: 0, in_progress: 1, blocked: 0, awaiting_review: 0, done: 1, closed: 0 } },
    currentWorkspace: null,
    latestHistoricalAgent: null,
    costSummary: null,
    stageStopReason: null,
    ...overrides,
  };
}

function makeConnection(): ConnectionDto {
  return {
    id: "con_1",
    name: "Mac Studio",
    place: "127.0.0.1:19999",
    url: "ws://127.0.0.1:19999",
    transport: "direct",
    freshness: "live",
    connected: true,
    retrying: false,
    retryAttempt: 0,
    lastSeenAt: "2026-12-01T00:00:00.000Z",
    lastError: null,
    paseoWebUrl: null,
    injectFolioMcp: true,
    allowHumanPermissionProxy: false,
    systemPrompt: "",
    agents: [
      {
        id: "agt_free",
        title: "Free helper",
        cwd: "/work/folio",
        workspaceId: "ws_1",
        provider: "codex",
        model: "gpt-5",
        status: "idle",
        execution: "idle",
        archivedAt: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
        paseoUrl: null,
        labels: {},
        activeStageBinding: null,
        activeTurn: null,
        pendingPermissions: [],
        attentionReason: null,
        requiresAttention: false,
        lastError: null,
        background: false,
      },
    ],
    modelCatalog: null,
    workspaces: [],
  } as unknown as ConnectionDto;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  setViewport(1280);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sheet-lens store and filter primitives", () => {
  it("defaults to chat, persists to localStorage, recovers from invalid/throwing storage, syncs cross-tab, and works standalone", async () => {
    expect(DEFAULT_SHEET_LENS).toBe("chat");
    expect(isSheetLens("chat")).toBe(true);
    expect(isSheetLens("invalid")).toBe(false);
    expect(readStoredSheetLens()).toBe("chat");

    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "bogus");
    expect(readStoredSheetLens()).toBe("chat");

    writeStoredSheetLens("workflow");
    expect(readStoredSheetLens()).toBe("workflow");

    const getSpy = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const setSpy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(readStoredSheetLens()).toBe("chat");
    expect(() => writeStoredSheetLens("hybrid")).not.toThrow();
    getSpy.mockRestore();
    setSpy.mockRestore();

    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "chat");
    function Probe({ id }: { id: string }) {
      const { lens, setLens } = useSheetLens();
      return (
        <div data-probe={id} data-lens={lens}>
          <button type="button" onClick={() => setLens("hybrid")}>hybrid</button>
          <button type="button" onClick={() => setLens("workflow")}>workflow</button>
        </div>
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <>
          <SheetLensProvider>
            <Probe id="in-provider" />
          </SheetLensProvider>
          <Probe id="standalone" />
        </>,
      );
    });
    expect(host.querySelector('[data-probe="in-provider"]')?.getAttribute("data-lens")).toBe("chat");
    expect(host.querySelector('[data-probe="standalone"]')?.getAttribute("data-lens")).toBe("chat");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-probe="in-provider"] button')!.click();
    });
    expect(localStorage.getItem(SHEET_LENS_STORAGE_KEY)).toBe("hybrid");
    expect(host.querySelector('[data-probe="in-provider"]')?.getAttribute("data-lens")).toBe("hybrid");

    // Cross-tab storage event syncs both Provider and standalone hook.
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: SHEET_LENS_STORAGE_KEY, newValue: "workflow" }));
    });
    expect(host.querySelector('[data-probe="in-provider"]')?.getAttribute("data-lens")).toBe("workflow");
    expect(host.querySelector('[data-probe="standalone"]')?.getAttribute("data-lens")).toBe("workflow");
  });

  it("filters sheet blocks by 3 lenses, preserves pairedComment in chat and local/unknown in workflow, and keeps processGroup key stable across appends", async () => {
    const entries: ChatEntry[] = [
      { seq: 1, kind: "tool", timestamp: "2026-12-01T00:00:01.000Z", text: "read_file a.ts" },
      { seq: 2, kind: "tool", timestamp: "2026-12-01T00:00:02.000Z", text: "edit_file a.ts" },
      { seq: 3, kind: "assistant", timestamp: "2026-12-01T00:00:03.000Z", text: "完成修改" },
    ];
    const items = entries.map((entry) => ({
      key: `chat:t${entry.seq}`,
      entry,
      role: "active" as const,
      targetRunId: "run_1",
      windowRunId: "run_1",
      unprovenReason: null,
    }));
    const commentRow = {
      rowKey: "cmt_1",
      commentId: "cmt_1",
      actorType: "human" as const,
      actorName: "Owner",
      at: "2026-12-01T00:05:00.000Z",
      comment: makeDetail().comments[0]!,
      children: [],
      stageId: "stg_1",
      stageName: "开发",
      runId: "run_1",
    };
    const blocks1 = buildSheetFeed(
      [commentRow as never],
      {
        activeItems: items,
        localItems: [
          {
            key: "loc_1",
            source: "chat",
            at: "2026-12-01T00:06:00.000Z",
            clientMessageId: "c1",
            messageId: "m1",
            runId: "run_1",
            binding: { connectionId: "con_1", endpointGeneration: 1, agentId: "agt_live" },
            text: "发送中",
            state: "unknown",
            reason: null,
            reconcile: null,
          },
        ],
      },
    );

    const chatBlocks = filterSheetBlocksByLens(blocks1, "chat");
    expect(chatBlocks.map((b) => b.kind)).toEqual(["processGroup", "chat", "local"]);
    const hybridBlocks = filterSheetBlocksByLens(blocks1, "hybrid");
    expect(hybridBlocks.map((b) => b.kind)).toEqual(["processGroup", "chat", "commentGroup", "local"]);
    const workflowBlocks = filterSheetBlocksByLens(blocks1, "workflow");
    expect(workflowBlocks.map((b) => b.kind)).toEqual(["commentGroup", "local"]);

    // Stability of processGroup key across streaming append (t1+t2 -> t1+t2+t3):
    const groupA = groupChatBlocks(items.slice(0, 2));
    const itemsWithThird = [
      ...items.slice(0, 2),
      {
        key: "chat:t4",
        entry: { seq: 4, kind: "tool" as const, timestamp: "2026-12-01T00:00:02.500Z", text: "bash npm test" },
        role: "active" as const,
        targetRunId: "run_1",
        windowRunId: "run_1",
        unprovenReason: null,
      },
    ];
    const groupB = groupChatBlocks(itemsWithThird);
    expect(groupA[0]?.key).toBe("proc:chat:t1");
    expect(groupB[0]?.key).toBe("proc:chat:t1");

    // Mount SheetProcessGroupRow, toggle open, append step -> stays open with 3 steps!
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetProcessGroupRow
            key={groupA[0]!.key}
            items={groupA[0]!.kind === "processGroup" ? groupA[0]!.items : []}
            role="active"
            targetRunId="run_1"
            unprovenReason={null}
            resolveRun={() => null}
          />
        </LanguageProvider>,
      );
    });
    const groupEl = host.querySelector<HTMLElement>(".sheet-process-group")!;
    expect(groupEl.getAttribute("data-open")).toBe("false");
    await act(async () => { host.querySelector<HTMLButtonElement>(".sheet-process-toggle")!.click(); });
    expect(host.querySelector(".sheet-process-group")?.getAttribute("data-open")).toBe("true");
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetProcessGroupRow
            key={groupB[0]!.key}
            items={groupB[0]!.kind === "processGroup" ? groupB[0]!.items : []}
            role="active"
            targetRunId="run_1"
            unprovenReason={null}
            resolveRun={() => null}
          />
        </LanguageProvider>,
      );
    });
    expect(host.querySelector(".sheet-process-group")?.getAttribute("data-open")).toBe("true");
    expect(host.querySelectorAll(".sheet-process-step")).toHaveLength(3);
  });

  it("checks agent chat history and stage rail selectability rules", () => {
    expect(hasAgentChatHistory([])).toBe(false);
    expect(hasAgentChatHistory([makeRun("r1", "s1", { paseoEndpointGeneration: null })])).toBe(false);
    expect(hasAgentChatHistory([makeRun("r1", "s1", { paseoEndpointGeneration: 1 })])).toBe(true);
    expect(hasAgentChatHistory([makeRun("r1", "s1", { driverType: "webhook", paseoAgentId: null, paseoEndpointGeneration: null })])).toBe(true);

    const pendingUnrun = makeStage("s2", "发布", 2, "pending");
    const delivered = makeStage("s0", "调研", 0, "delivered");
    expect(isStageSelectable(pendingUnrun, "s1", [])).toBe(false);
    expect(isStageSelectable(pendingUnrun, "s2", [])).toBe(true);
    expect(isStageSelectable(delivered, "s1", [])).toBe(true);
  });
});

describe("WorkspaceSheetView unified Paseo tool folding", () => {
  it("groups contiguous tool/reasoning/short-narration into one SheetProcessGroupRow while preserving workspace-sheet turn actions", async () => {
    const entries: ChatEntry[] = [
      { seq: 1, kind: "user", timestamp: "2026-12-01T00:00:00.000Z", text: "请检查日志" },
      { seq: 2, kind: "reasoning", timestamp: "2026-12-01T00:00:01.000Z", text: "先看下 server.log" },
      { seq: 3, kind: "tool", timestamp: "2026-12-01T00:00:02.000Z", text: "read_file server.log" },
      { seq: 4, kind: "assistant", timestamp: "2026-12-01T00:00:03.000Z", text: "继续查配置文件" },
      { seq: 5, kind: "tool", timestamp: "2026-12-01T00:00:04.000Z", text: "bash rg err" },
      { seq: 6, kind: "assistant", timestamp: "2026-12-01T00:00:05.000Z", text: "已定位到配置问题并完成修复。" },
    ];
    vi.stubGlobal("EventSource", undefined);
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/timeline")) {
        return {
          available: true,
          archived: false,
          epoch: "ep_1",
          entries,
          hasOlder: false,
          hasNewer: false,
          oldestSeq: 1,
          newestSeq: 6,
          truncated: false,
        } as never;
      }
      if (path.includes("/workspaces/ws_1")) {
        return {
          endpointGeneration: 1,
          workspace: { id: "ws_1", cwd: "/work/folio", name: "folio", title: "folio", git: null, worktree: null },
          agents: makeConnection().agents,
          hostFeatures: { realtimeVoice: false, voiceDictation: false, terminal: false, files: false, git: false },
        } as never;
      }
      return { providers: [], profiles: [], items: [], commands: [], subagents: [] } as never;
    });

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <WorkspaceSheetView
            connectionId="con_1"
            workspaceId="ws_1"
            requestedAgentId="agt_free"
            connections={[makeConnection()]}
            projects={[makeProject()]}
            visible
            onBackToDeck={() => undefined}
            onOpenWorkspace={() => undefined}
            onOpenTask={() => undefined}
          />
        </LanguageProvider>,
      );
    });
    await flush();

    // Contiguous reasoning + tool + sandwiched short narration + tool collapse into ONE process group!
    const groups = host.querySelectorAll(".sheet-process-group");
    expect(groups).toHaveLength(1);
    expect(host.textContent).toContain("已定位到配置问题并完成修复。");
    // Turn actions (quote / send to side chat / fork) stay intact on assistant message.
    const assistantMsg = host.querySelector('[data-kind="assistant"]')!;
    expect(assistantMsg.querySelector(".sheet-turn-actions")).not.toBeNull();
  });
});

describe("D-U1 site-wide lens, unified paper shell, D1=o1 gate strip, clickable rail, and D2=o1 dossier drawer", () => {
  it("omits lens controls from horizon across views and renders one header lens switch per viewport (segmented on wide desktop/inbox, dropdown on narrow inbox/mobile)", async () => {
    const detail = makeDetail();
    vi.spyOn(api, "request").mockResolvedValue(detail as never);
    vi.stubGlobal("EventSource", undefined);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const assertNoHorizonLens = () => {
      const horizon = host.querySelector(".horizon");
      expect(horizon).not.toBeNull();
      expect(horizon?.querySelector('[data-lens-group="horizon"]')).toBeNull();
      expect(horizon?.querySelector('[data-sheet-lens-trigger="horizon"]')).toBeNull();
      expect(horizon?.querySelector(".hz-lens-trigger")).toBeNull();
      expect(horizon?.querySelector(".hz-popover.lens-pop")).toBeNull();
      expect(horizon?.querySelector(".lens-seg")).toBeNull();
    };

    const renderShell = (
      view: "overview" | "board" | "workspace" | "settings",
      withTaskDetail: boolean,
      inboxBridge: InboxDetailBridge | null = null,
    ) => (
      <LanguageProvider>
        <SheetLensProvider>
          <AppShell
            demo={false}
            view={view}
            connections={[makeConnection()]}
            inboxCount={1}
            authRequired={false}
            shortcutsOpen={false}
            platform="apple"
            contentRef={{ current: null }}
            search={null}
            extra={null}
            onGo={() => undefined}
            onOpenShare={() => undefined}
            onShowTasks={() => undefined}
            onOpenPending={() => undefined}
            onExpired={() => undefined}
            onOpenShortcuts={() => undefined}
            onOpenSearch={() => undefined}
          >
            {withTaskDetail ? (
              <TaskDetail
                taskId={detail.task.id}
                projects={[makeProject()]}
                connections={[makeConnection()]}
                revision={1}
                inbox={inboxBridge}
                onChanged={() => undefined}
                onClose={() => undefined}
                onOpenTask={() => undefined}
              />
            ) : (
              <div data-non-task-view={view} />
            )}
          </AppShell>
        </SheetLensProvider>
      </LanguageProvider>
    );

    const makeInboxBridge = (wide: boolean): InboxDetailBridge => ({
      wide,
      item: null,
      handled: false,
      departed: false,
      index: 0,
      total: 1,
      canPrevious: false,
      canNext: false,
      decisionsLocked: false,
      onPrevious: () => undefined,
      onNext: () => undefined,
      onExpand: () => undefined,
      onInboxAction: () => undefined,
      readCache: () => detail,
      writeCache: () => undefined,
      onFresh: () => undefined,
      onBindLeaveGuard: () => undefined,
      resetScroll: () => undefined,
    });

    // 0. Non-task views (overview, board, workspace, settings) at 1440px and 375px: zero lens controls anywhere.
    for (const width of [1440, 375]) {
      setViewport(width);
      for (const view of ["overview", "board", "workspace", "settings"] as const) {
        await act(async () => { root!.render(renderShell(view, false)); });
        await flush();
        assertNoHorizonLens();
        expect(host.querySelectorAll("[data-lens-group]")).toHaveLength(0);
        expect(host.querySelectorAll("[data-sheet-lens-trigger]")).toHaveLength(0);
      }
    }

    // 1. Standalone desktop (1440px & 1280px): horizon has NO lens, DetailHeader renders 1 segmented bar in .task-detail-paper-actions.
    for (const width of [1440, 1280]) {
      setViewport(width);
      await act(async () => { root!.render(renderShell("board", true, null)); });
      await flush();
      assertNoHorizonLens();
      expect(host.querySelectorAll("[data-lens-group]")).toHaveLength(1);
      expect(host.querySelector('.task-detail-paper-actions .lens-seg[data-lens-group="header"]')).not.toBeNull();
      expect(host.querySelectorAll('.task-detail-paper-actions [data-lens-group="header"] button')).toHaveLength(3);
      expect(host.querySelector('[data-sheet-lens-trigger="header"]')).toBeNull();
      expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");
    }

    // 2. Wide split inbox (1440px, inbox.wide = true): DetailHeader renders segmented bar, no duplicates.
    setViewport(1440);
    await act(async () => { root!.render(renderShell("overview", true, makeInboxBridge(true))); });
    await flush();
    assertNoHorizonLens();
    expect(host.querySelectorAll("[data-lens-group]")).toHaveLength(1);
    expect(host.querySelector('.task-detail-paper-actions .lens-seg[data-lens-group="header"]')).not.toBeNull();
    expect(host.querySelector('[data-sheet-lens-trigger="header"]')).toBeNull();

    // 3. Narrow inbox overlay (1040px, inbox.wide = false): DetailHeader converges to dropdown capsule.
    await act(async () => { setViewport(1040); root!.render(renderShell("overview", true, makeInboxBridge(false))); });
    await flush();
    assertNoHorizonLens();
    expect(host.querySelector(".detail.sheet-paper")).not.toBeNull();
    expect(host.querySelectorAll("[data-lens-group]")).toHaveLength(1);
    expect(host.querySelector(".task-detail-paper-actions .lens-seg")).toBeNull();
    const narrowTrigger = host.querySelector<HTMLButtonElement>('.task-detail-paper-actions [data-sheet-lens-trigger="header"]');
    expect(narrowTrigger).not.toBeNull();
    expect(narrowTrigger?.classList.contains("header-lens-trigger")).toBe(true);
    await act(async () => { narrowTrigger!.click(); });
    const workflowRadio = host.querySelector<HTMLButtonElement>('.header-lens-popover [data-sheet-lens="workflow"]');
    expect(workflowRadio).not.toBeNull();
    await act(async () => { workflowRadio!.click(); });
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("workflow");
    expect(localStorage.getItem(SHEET_LENS_STORAGE_KEY)).toBe("workflow");

    // 4. Mobile (375px): horizon has NO lens trigger, DetailHeader renders compact dropdown capsule in .sheet-mobile-meta-triggers.
    await act(async () => { setViewport(375); root!.render(renderShell("board", true, null)); });
    await flush();
    assertNoHorizonLens();
    expect(host.querySelectorAll("[data-lens-group]")).toHaveLength(1);
    expect(host.querySelector(".lens-seg")).toBeNull();
    const mobileTrigger = host.querySelector<HTMLButtonElement>('.sheet-mobile-meta-triggers [data-sheet-lens-trigger="header"]');
    expect(mobileTrigger).not.toBeNull();
    expect(mobileTrigger?.classList.contains("header-lens-pill")).toBe(true);
    expect(mobileTrigger?.getAttribute("data-sheet-lens-active")).toBe("workflow");
  });

  it("persists lens preference across tasks via top-level SheetLensProvider and localStorage", async () => {
    const detailA = makeDetail();
    const detailB = makeDetail({
      task: { ...detailA.task, id: "tsk_lens_b", title: "跨任务记忆测试任务 B" },
    });
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("tsk_lens_b")) return detailB as never;
      return detailA as never;
    });
    vi.stubGlobal("EventSource", undefined);
    setViewport(1440);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const renderTask = (taskId: string) => (
      <LanguageProvider>
        <SheetLensProvider>
          <TaskDetail
            taskId={taskId}
            projects={[makeProject()]}
            connections={[makeConnection()]}
            revision={1}
            onChanged={() => undefined}
            onClose={() => undefined}
            onOpenTask={() => undefined}
          />
        </SheetLensProvider>
      </LanguageProvider>
    );

    await act(async () => { root!.render(renderTask("tsk_lens")); });
    await flush();
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");

    const hybridBtn = host.querySelector<HTMLButtonElement>('[data-lens-group="header"] button[data-sheet-lens="hybrid"]');
    expect(hybridBtn).not.toBeNull();
    await act(async () => { hybridBtn!.click(); });
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("hybrid");
    expect(localStorage.getItem(SHEET_LENS_STORAGE_KEY)).toBe("hybrid");

    // Open Task B under the same provider -> automatically inherits "hybrid".
    await act(async () => { root!.render(renderTask("tsk_lens_b")); });
    await flush();
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-task-id")).toBe("tsk_lens_b");
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("hybrid");
    expect(host.querySelector('[data-lens-group="header"] button[data-sheet-lens="hybrid"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("supports D1=o1 in-place gate expand/collapse without mutating global lens, auto-expands on zero-agent tasks, and preserves composer draft across hot lens switches", async () => {
    const detail = makeDetail();
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/chat")) return { entries: [], hasMore: false, nextCursor: null, runId: "run_1" } as never;
      return detail as never;
    });
    vi.stubGlobal("EventSource", undefined);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetLensProvider>
            <AppShell
              demo={false}
              view="board"
              connections={[makeConnection()]}
              inboxCount={1}
              authRequired={false}
              shortcutsOpen={false}
              platform="apple"
            contentRef={{ current: null }}
              search={null}
              extra={null}
              onGo={() => undefined}
              onOpenShare={() => undefined}
              onShowTasks={() => undefined}
              onOpenPending={() => undefined}
              onExpired={() => undefined}
              onOpenShortcuts={() => undefined}
              onOpenSearch={() => undefined}
            >
              <TaskDetail
                taskId={detail.task.id}
                projects={[makeProject()]}
                connections={[makeConnection()]}
                revision={1}
                onChanged={() => undefined}
                onClose={() => undefined}
                onOpenTask={() => undefined}
              />
            </AppShell>
          </SheetLensProvider>
        </LanguageProvider>,
      );
    });
    await flush();

    // Default chat lens with agent history: collapsed single-line gate strip + comments hidden.
    expect(host.querySelector(".sheet-gate-strip")).not.toBeNull();
    expect(host.querySelector(".decision-panel")).toBeNull();
    expect(host.textContent).not.toContain("这是普通评论内容");

    // Type draft in bottom composer.
    const composer = host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
    await act(async () => { setTextarea(composer, "保留中的对话草稿"); });

    // D1=o1: Expand gate in place -> DecisionPanel visible, global lens stays "chat"!
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-gate-expand="true"]')!.click(); });
    expect(host.querySelector(".decision-panel")).not.toBeNull();
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");
    expect(localStorage.getItem(SHEET_LENS_STORAGE_KEY)).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("保留中的对话草稿");

    // Open reject draft and type a reason -> collapsing gate prompts unsaved confirmation!
    const rejectBtn = [...host.querySelectorAll<HTMLButtonElement>(".decision-panel button")].find((b) => b.textContent === "打回重做")!;
    await act(async () => { rejectBtn.click(); });
    const rejectBox = host.querySelector<HTMLTextAreaElement>(".reject-form textarea")!;
    await act(async () => { setTextarea(rejectBox, "未提交的打回理由"); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-gate-collapse="true"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("有尚未保存的内容");
    // Cancel stays expanded with draft intact; confirming discard collapses AND clears reject draft ([I3]).
    const stayBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "继续编辑")!;
    await act(async () => { stayBtn.click(); });
    expect(host.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("未提交的打回理由");

    // Hot-switch chat -> hybrid -> workflow -> chat preserves composer draft and keeps dirty reject gate expanded!
    const headerLensBtns = [...host.querySelectorAll<HTMLButtonElement>('[data-lens-group="header"] button')];
    await act(async () => { headerLensBtns[1]!.click(); }); // hybrid
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("hybrid");
    expect(host.textContent).toContain("这是普通评论内容");
    expect(host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("保留中的对话草稿");

    await act(async () => { headerLensBtns[2]!.click(); }); // workflow
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("workflow");
    expect(host.querySelector(".acceptance-checklist")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("保留中的对话草稿");

    await act(async () => { headerLensBtns[0]!.click(); }); // back to chat with dirty reject draft
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");
    expect(host.querySelector(".decision-panel")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("未提交的打回理由");

    // Confirming discard on gate collapse clears rejectDraft truthfully ([I3]).
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-gate-collapse="true"]')!.click(); });
    const discardBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "放弃并离开")!;
    await act(async () => { discardBtn.click(); });
    expect(host.querySelector(".sheet-gate-strip")).not.toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-gate-expand="true"]')!.click(); });
    expect(host.querySelector(".reject-form")).toBeNull();
  });

  it("handles clickable stage rail history viewing in chat lens, D2=o1 dossier drawer tabs/Escape/deep-links, and SideChat mutual exclusion", async () => {
    const detail = makeDetail();
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/chat")) return { entries: [], hasMore: false, nextCursor: null, runId: "run_0" } as never;
      return detail as never;
    });
    vi.stubGlobal("EventSource", undefined);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetLensProvider>
            <TaskDetail
              taskId={detail.task.id}
              projects={[makeProject()]}
              connections={[makeConnection()]}
              revision={1}
              onChanged={() => undefined}
              onClose={() => undefined}
              onOpenTask={() => undefined}
            />
          </SheetLensProvider>
        </LanguageProvider>,
      );
    });
    await flush();

    // Pending unrun stage button is disabled; delivered historical stage is clickable.
    const stage0Btn = host.querySelector<HTMLButtonElement>('.sheet-stage-strip .stage-pill[data-stage-id="stg_0"]')!;
    const stage2Btn = host.querySelector<HTMLButtonElement>('.sheet-stage-strip .stage-pill[data-stage-id="stg_2"]')!;
    expect(stage0Btn.disabled).toBe(false);
    expect(stage2Btn.disabled).toBe(true);

    // Click historical stage in chat lens -> shows historical viewing banner & back button.
    await act(async () => { stage0Btn.click(); });
    expect(host.querySelector(".sheet-stage-view-banner")).not.toBeNull();
    expect(host.querySelector(".sheet-stage-view-banner")?.textContent).toContain("调研");
    await act(async () => { host.querySelector<HTMLButtonElement>(".sheet-stage-view-banner button")!.click(); });
    expect(host.querySelector(".sheet-stage-view-banner")).toBeNull();

    // D2=o1 Dossier drawer: closed by default, 4 tabs, mutual exclusion with SideChatPane.
    expect(host.querySelector(".dossier-pane")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click(); });
    expect(host.querySelector(".dossier-pane")).not.toBeNull();
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-right-pane")).toBe("dossier");
    expect(host.querySelectorAll('.dossier-tabs [role="tab"]')).toHaveLength(4);
    expect(host.querySelector(".dossier-pane")?.textContent).toContain("任务档案说明文本");

    // Opening SideChat closes Dossier (mutual exclusion).
    const sideChatBtn = [...host.querySelectorAll<HTMLButtonElement>(".task-detail-paper-actions button")].find((b) => b.textContent?.includes("副聊"))!;
    await act(async () => { sideChatBtn.click(); });
    expect(host.querySelector(".dossier-pane")).toBeNull();
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-right-pane")).toBe("sidechat");

    // Clicking child summary link in header opens Dossier -> Links tab and closes SideChat.
    const childLink = [...host.querySelectorAll<HTMLButtonElement>(".task-detail-hierarchy button")].find((b) => b.textContent?.includes("1/2"))!;
    await act(async () => { childLink.click(); });
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-right-pane")).toBe("dossier");
    expect(host.querySelector('[data-dossier-tab="links"]')?.getAttribute("aria-selected")).toBe("true");

    // Escape closes clean Dossier drawer.
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector(".dossier-pane")).toBeNull();
  });

  it("[B1] preserves dirty ReviewBriefPanel draft/note across hybrid -> chat -> hybrid without unmounting, and [I3] clears reject draft on confirmed gate collapse", async () => {
    const activeBrief = {
      id: "rb_dirty",
      taskId: "tsk_lens",
      taskStageId: "stg_1",
      stageName: "开发",
      stagePosition: 1,
      kind: "decision" as const,
      approvalEffect: "complete_stage" as const,
      status: "pending_review" as const,
      activeRunId: "run_1",
      latestRev: 1,
      rev: 1,
      title: "交互定稿简报",
      bottomLine: "请确认选项并填写说明。",
      decisionCount: 1,
      openAnnotationCount: 0,
      totalAnnotationCount: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      revision: {
        briefId: "rb_dirty",
        rev: 1,
        stageRunId: "run_1",
        approvalEffect: "complete_stage" as const,
        title: "交互定稿简报",
        bottomLine: "请确认选项并填写说明。",
        attachmentIds: [],
        attachments: [],
        changeSummary: "",
        addressedAnnotationIds: [],
        sections: [{ id: "sec_1", heading: "方案", summary: "要点", body: "详细内容", collapsedByDefault: false }],
        decisions: [
          {
            id: "dec_1",
            title: "选择方案",
            required: true,
            options: [
              { id: "opt_a", label: "方案 A", description: "首选", recommended: true, pros: [], cons: [] },
              { id: "opt_b", label: "方案 B", description: "备选", recommended: false, pros: [], cons: [] },
            ],
          },
        ],
        choices: [],
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      annotations: [],
      outcomeAction: null,
      outcomeNote: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeCommentId: null,
      revisions: [{ rev: 1, createdAt: "2026-12-01T00:00:00.000Z", changeSummary: "" }],
    };
    const detail = makeDetail({ activeBrief: activeBrief as unknown as NonNullable<DetailPayload["activeBrief"]> });
    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/chat")) return { entries: [], hasMore: false, nextCursor: null, runId: "run_1" } as never;
      return detail as never;
    });
    vi.stubGlobal("EventSource", undefined);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetLensProvider>
            <AppShell
              demo={false}
              view="board"
              connections={[makeConnection()]}
              inboxCount={1}
              authRequired={false}
              shortcutsOpen={false}
              platform="apple"
              contentRef={{ current: null }}
              search={null}
              extra={null}
              onGo={() => undefined}
              onOpenShare={() => undefined}
              onShowTasks={() => undefined}
              onOpenPending={() => undefined}
              onExpired={() => undefined}
              onOpenShortcuts={() => undefined}
              onOpenSearch={() => undefined}
            >
              <TaskDetail
                taskId={detail.task.id}
                projects={[makeProject()]}
                connections={[makeConnection()]}
                revision={1}
                onChanged={() => undefined}
                onClose={() => undefined}
                onOpenTask={() => undefined}
              />
            </AppShell>
          </SheetLensProvider>
        </LanguageProvider>,
      );
    });
    await flush();

    // Dirty the ReviewBriefPanel overall note in hybrid lens.
    const briefPanel = host.querySelector(".rb-panel")!;
    expect(briefPanel).not.toBeNull();
    const noteInput = host.querySelector<HTMLInputElement>(".rb-overall-note")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(noteInput, "未提交的简报意见");
      noteInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(noteInput.value).toBe("未提交的简报意见");

    // Switch hybrid -> chat: gate auto-expands synchronously WITHOUT unmounting ReviewBriefPanel!
    const headerLensBtns = [...host.querySelectorAll<HTMLButtonElement>('[data-lens-group="header"] button')];
    await act(async () => { headerLensBtns[0]!.click(); });
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("chat");
    expect(host.querySelector(".rb-panel")).toBe(briefPanel);
    expect(host.querySelector<HTMLInputElement>(".rb-overall-note")?.value).toBe("未提交的简报意见");

    // Switch chat (expanded) -> workflow -> hybrid: ReviewBriefPanel stays mounted with same DOM instance & value!
    await act(async () => { headerLensBtns[2]!.click(); });
    expect(host.querySelector(".rb-panel")).toBe(briefPanel);
    expect(host.querySelector<HTMLInputElement>(".rb-overall-note")?.value).toBe("未提交的简报意见");
    await act(async () => { headerLensBtns[1]!.click(); });
    expect(host.querySelector(".rb-panel")).toBe(briefPanel);
    expect(host.querySelector<HTMLInputElement>(".rb-overall-note")?.value).toBe("未提交的简报意见");
  });

  it("[B2] guards dirty Properties when clicking Send to Side Chat, and [I1] clears historical stage selection when leaving chat lens", async () => {
    const base = makeDetail();
    const detail = makeDetail({
      task: { ...base.task, status: "in_progress", workflowState: "running" },
      runs: [
        makeRun("run_0", "stg_0", { status: "delivered", paseoAgentId: "agt_old" }),
        makeRun("run_1", "stg_1", { status: "running", paseoAgentId: "agt_live" }),
      ],
    });
    vi.spyOn(api, "request").mockImplementation(async (path: string) => {
      if (path.includes("/timeline")) {
        return {
          available: true,
          epoch: "ep_1",
          entries: [{ seq: 1, kind: "assistant", timestamp: "2026-12-01T00:01:00.000Z", text: "这是一条可发送到副聊的回复" }],
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: { epoch: "ep_1", seq: 1 },
          endCursor: { epoch: "ep_1", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          gap: false,
          staleCursor: false,
          reset: false,
          retirements: [],
          connectionId: "con_1",
          endpointGeneration: 1,
          agentId: "agt_live",
        } as never;
      }
      return detail as never;
    });
    vi.stubGlobal("EventSource", undefined);

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <SheetLensProvider>
            <AppShell
              demo={false}
              view="board"
              connections={[makeConnection()]}
              inboxCount={1}
              authRequired={false}
              shortcutsOpen={false}
              platform="apple"
              contentRef={{ current: null }}
              search={null}
              extra={null}
              onGo={() => undefined}
              onOpenShare={() => undefined}
              onShowTasks={() => undefined}
              onOpenPending={() => undefined}
              onExpired={() => undefined}
              onOpenShortcuts={() => undefined}
              onOpenSearch={() => undefined}
            >
              <TaskDetail
                taskId={detail.task.id}
                projects={[makeProject()]}
                connections={[makeConnection()]}
                revision={1}
                onChanged={() => undefined}
                onClose={() => undefined}
                onOpenTask={() => undefined}
              />
            </AppShell>
          </SheetLensProvider>
        </LanguageProvider>,
      );
    });
    await flush();

    // [I1] Select historical stage stg_0 in chat lens -> switching to hybrid clears selectedStageId highlight!
    const stage0Btn = host.querySelector<HTMLButtonElement>('.sheet-stage-strip .stage-pill[data-stage-id="stg_0"]')!;
    await act(async () => { stage0Btn.click(); });
    expect(stage0Btn.getAttribute("data-stage-selected")).toBe("true");
    const headerLensBtns = [...host.querySelectorAll<HTMLButtonElement>('[data-lens-group="header"] button')];
    await act(async () => { headerLensBtns[1]!.click(); }); // hybrid
    expect(host.querySelector('.sheet-stage-strip .stage-pill[data-stage-id="stg_0"]')?.getAttribute("data-stage-selected")).toBeNull();
    expect(host.querySelector('.sheet-stage-strip .stage-pill[data-stage-id="stg_1"]')?.getAttribute("data-stage-selected")).toBe("true");

    // [B2] Open docked Dossier -> Properties -> Edit, then click "发送到副聊" on assistant turn -> prompts unsaved dialog!
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')!.click(); });
    const editBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "编辑属性")!;
    await act(async () => { editBtn.click(); });

    const sendToSideChatBtn = [...host.querySelectorAll<HTMLButtonElement>(".sheet-turn-actions button")]
      .find((b) => b.getAttribute("aria-label")?.includes("副聊") || b.textContent?.includes("副聊"))!;
    expect(sendToSideChatBtn).toBeDefined();
    await act(async () => { sendToSideChatBtn.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("有尚未保存的内容");
    // Cancel keeps dirty Properties open and does not open SideChat.
    const stayBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "继续编辑")!;
    await act(async () => { stayBtn.click(); });
    expect(host.querySelector(".detail.sheet-paper")?.getAttribute("data-right-pane")).toBe("dossier");
  });

  it("layers TaskDossierDrawer below Radix dialogs and WorkspaceToolsOverlay (Files/Diff/Terminal) and preserves supportsTaskWorkspaceTerminal", () => {
    const readZIndex = (filePath: string, selector: string): number => {
      const css = readFileSync(resolve(process.cwd(), filePath), "utf8");
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`${escaped}\\s*\\{[^}]*?z-index:\\s*(\\d+)`).exec(css);
      if (!match?.[1]) throw new Error(`Missing z-index for ${selector} in ${filePath}`);
      return Number(match[1]);
    };

    const horizonZ = readZIndex("client/src/styles/shell.css", ".horizon");
    const dossierBackdropZ = readZIndex("client/src/styles/detail.css", ".dossier-backdrop");
    const dossierPaneZ = readZIndex("client/src/styles/detail.css", ".dossier-pane");
    const dialogOverlayZ = readZIndex("client/src/styles/dialogs.css", ".dialog-overlay");
    const dialogContentZ = readZIndex("client/src/styles/dialogs.css", ".dialog-content");
    const wsToolsBackdropZ = readZIndex("client/src/styles/dialogs.css", ".ws-tools-backdrop");

    expect(dossierBackdropZ).toBeGreaterThan(horizonZ);
    expect(dossierPaneZ).toBeGreaterThan(dossierBackdropZ);
    expect(dossierPaneZ).toBeLessThan(dialogOverlayZ);
    expect(dialogOverlayZ).toBeLessThan(dialogContentZ);
    expect(dossierPaneZ).toBeLessThan(wsToolsBackdropZ);

    const conn = makeConnection();
    const baseDetail = makeDetail();
    const activeRunId = baseDetail.currentWorkspace?.stageRunId ?? baseDetail.task.currentRunId;
    const withActiveRun = (patch: Partial<StageRunDto>): DetailPayload => ({
      ...baseDetail,
      runs: baseDetail.runs.map((run) => (run.id === activeRunId ? { ...run, ...patch } : run)),
    });
    expect(supportsTaskWorkspaceTerminal(baseDetail, [conn])).toBe(true);
    expect(supportsTaskWorkspaceTerminal(
      withActiveRun({ capabilities: { workspaceFiles: true, terminal: false } as StageRunDto["capabilities"] }),
      [conn],
    )).toBe(false);
    expect(supportsTaskWorkspaceTerminal(
      withActiveRun({ capabilities: { workspaceFiles: true, terminal: true } as StageRunDto["capabilities"] }),
      [conn],
    )).toBe(true);
    expect(supportsTaskWorkspaceTerminal(
      withActiveRun({ driverType: "webhook" }),
      [conn],
    )).toBe(false);
    expect(supportsTaskWorkspaceTerminal(baseDetail, [{ ...conn, capabilities: { terminal: false } as ConnectionDto["capabilities"] }])).toBe(false);
    expect(supportsTaskWorkspaceTerminal(baseDetail, [])).toBe(true);
  });
});
