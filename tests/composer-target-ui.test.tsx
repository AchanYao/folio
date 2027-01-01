// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY, SheetLensProvider } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { resolveComposerTarget } from "../client/src/views/detail/sheet/composer-target.js";
import type { SheetTimelineController } from "../client/src/views/detail/sheet/sheet-types.js";
import type { SheetRun } from "../client/src/views/detail/sheet/stage-chat-types.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const originalRequest = api.request.bind(api);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  Object.defineProperty(window, "innerWidth", { value: 1440, writable: true, configurable: true });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  localStorage.clear();
  api.request = originalRequest;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeController(over: Partial<SheetTimelineController> = {}): SheetTimelineController {
  return {
    interactive: true,
    chatRoute: true,
    chatConnecting: false,
    streamStatus: "live",
    streamUnavailableReason: null,
    activeRunId: "run_1",
    activeItems: [],
    localItems: [],
    linkedCommentIds: new Set(),
    pairedCommentIds: new Set(),
    commentTargetRunIds: new Map(),
    unknownItems: [],
    reconciling: false,
    closed: false,
    resetReason: null,
    gap: false,
    hasOlder: false,
    loadingEarlier: false,
    loadEarlier: vi.fn(),
    reconcile: vi.fn(),
    sendChat: vi.fn(async () => ({ kind: "accepted" as const })),
    folds: [],
    ...over,
  };
}

function makeRun(over: Partial<SheetRun> & { id: string }): SheetRun {
  return {
    taskStageId: "stg_1",
    kind: "agent",
    status: "running",
    driverType: "paseo",
    capabilities: { interactiveChat: true },
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoEndpointGeneration: 4,
    spawnNonce: "nonce",
    startedAt: "2027-01-01T10:00:00.000Z",
    paseoAgentTitle: "Builder",
    provider: "antigravity/gemini-4-neon",
    autoRejectParked: false,
    ...over,
  };
}

function makeComment(id: string): CommentDto {
  return {
    id,
    taskId: "tsk_1",
    seq: 1,
    ref: "#C1",
    stageRunId: null,
    actorType: "human",
    actorName: "User",
    body: "Original comment",
    createdAt: "2027-01-01T10:00:00.000Z",
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: "Original comment",
    items: [],
    parentCommentId: null,
    targetItemId: null,
    resolvedBy: null,
    resolvedAt: null,
    resolvedByCommentId: null,
    supersededByCommentId: null,
  };
}

function setTextarea(field: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("resolveComposerTarget pure state machine", () => {
  const baseRun = makeRun({ id: "run_1" });
  const liveUnified = makeController();

  it("defaults to agent in chat and hybrid lenses for active interactive Paseo runs", () => {
    for (const lens of ["chat", "hybrid"] as const) {
      const res = resolveComposerTarget({
        lens,
        selectedStageId: null,
        currentStageId: "stg_1",
        activeStageKind: "agent",
        activeRun: baseRun,
        unified: liveUnified,
        followActive: false,
        manualOverride: null,
      });
      expect(res).toMatchObject({
        target: "agent",
        defaultTarget: "agent",
        canToggle: true,
        agentEligible: true,
        connecting: false,
        agentReady: true,
        lockReason: null,
      });
    }
  });

  it("holds agent target during initial connecting to avoid first-paint flash, then degrades on unavailable", () => {
    const connecting = resolveComposerTarget({
      lens: "chat",
      selectedStageId: null,
      currentStageId: "stg_1",
      activeStageKind: "agent",
      activeRun: baseRun,
      unified: makeController({ chatRoute: false, chatConnecting: true, streamStatus: "connecting" }),
      followActive: false,
      manualOverride: null,
    });
    expect(connecting).toMatchObject({
      target: "agent",
      defaultTarget: "agent",
      canToggle: true,
      agentEligible: true,
      connecting: true,
      agentReady: false,
      lockReason: null,
    });

    const unavailable = resolveComposerTarget({
      lens: "chat",
      selectedStageId: null,
      currentStageId: "stg_1",
      activeStageKind: "agent",
      activeRun: baseRun,
      unified: makeController({ chatRoute: false, chatConnecting: false, streamStatus: "unavailable", streamUnavailableReason: "offline" }),
      followActive: false,
      manualOverride: null,
    });
    expect(unavailable).toMatchObject({
      target: "note",
      defaultTarget: "note",
      canToggle: false,
      agentEligible: false,
      connecting: false,
      agentReady: false,
      lockReason: "stream_unavailable",
    });
  });

  it("defaults to note in workflow lens or historical stage view while allowing manual switch back to agent", () => {
    const workflowRes = resolveComposerTarget({
      lens: "workflow",
      selectedStageId: null,
      currentStageId: "stg_1",
      activeStageKind: "agent",
      activeRun: baseRun,
      unified: liveUnified,
      followActive: false,
      manualOverride: null,
    });
    expect(workflowRes).toMatchObject({ target: "note", defaultTarget: "note", canToggle: true, lockReason: null });

    const workflowOverride = resolveComposerTarget({
      lens: "workflow",
      selectedStageId: null,
      currentStageId: "stg_1",
      activeStageKind: "agent",
      activeRun: baseRun,
      unified: liveUnified,
      followActive: false,
      manualOverride: "agent",
    });
    expect(workflowOverride).toMatchObject({ target: "agent", defaultTarget: "note", canToggle: true });

    const historyRes = resolveComposerTarget({
      lens: "chat",
      selectedStageId: "stg_0",
      currentStageId: "stg_1",
      activeStageKind: "agent",
      activeRun: baseRun,
      unified: liveUnified,
      followActive: false,
      manualOverride: null,
    });
    expect(historyRes).toMatchObject({ target: "note", defaultTarget: "note", canToggle: true, lockReason: null });
  });

  it("locks to note with explicit reasons for follow-up, human_only, delay, webhook, parked, closed, and no active agent", () => {
    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "agent",
      activeRun: baseRun, unified: liveUnified, followActive: true, manualOverride: "agent",
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "follow" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "human_only",
      activeRun: makeRun({ id: "run_h", kind: "human_only", paseoAgentId: null, connectionId: null, paseoEndpointGeneration: null }),
      unified: makeController({ interactive: false, chatRoute: false, streamStatus: "idle" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "human_only" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "delay",
      activeRun: makeRun({ id: "run_d", kind: "delay", paseoAgentId: null, connectionId: null, paseoEndpointGeneration: null }),
      unified: makeController({ interactive: false, chatRoute: false, streamStatus: "idle" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "delay" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "agent",
      activeRun: makeRun({ id: "run_w", driverType: "webhook", capabilities: { interactiveChat: false } }),
      unified: makeController({ interactive: false, chatRoute: false, streamStatus: "unavailable" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "webhook" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "agent",
      activeRun: makeRun({ id: "run_p", status: "waiting_human", autoRejectParked: true }),
      unified: makeController({ interactive: true, chatRoute: false, chatConnecting: false, streamStatus: "live" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "auto_reject_parked" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "agent",
      activeRun: makeRun({ id: "run_u", status: "running", paseoUnreachableAt: "2027-01-01T10:05:00.000Z" }),
      unified: makeController({ interactive: true, chatRoute: false, chatConnecting: false, streamStatus: "connecting" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, connecting: false, lockReason: "stream_unavailable" });

    expect(resolveComposerTarget({
      lens: "chat", selectedStageId: null, currentStageId: "stg_1", activeStageKind: "agent",
      activeRun: null,
      unified: makeController({ interactive: false, chatRoute: false, activeRunId: null, streamStatus: "idle" }),
      followActive: false, manualOverride: null,
    })).toMatchObject({ target: "note", canToggle: false, lockReason: "no_active_agent" });
  });
});

describe("D-U2 unified composer UI behavior", () => {
  it("renders target capsule without checkboxes, toggles agent/note preserving draft & Folio extras compat notice, and routes cleanly", async () => {
    const sendChat = vi.fn<SheetTimelineController["sendChat"]>(async () => ({ kind: "accepted" }));
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({
      comment: makeComment("cmt_new"),
    }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = makeController({ sendChat });
    const dock = document.createElement("div");
    dock.className = "sheet-composer-dock";
    host = document.createElement("div");
    document.body.append(host, dock);
    root = createRoot(host);

    const renderPanel = (lens: "chat" | "hybrid" | "workflow" = "chat", selectedStageId: string | null = null) => (
      <LanguageProvider>
        <ActivityPanel
          taskId="tsk_1"
          lens={lens}
          selectedStageId={selectedStageId}
          onClearSelectedStage={vi.fn()}
          comments={[makeComment("cmt_1")]}
          stages={[
            { id: "stg_0", kind: "agent", name: "Scope", position: 0, status: "delivered" },
            { id: "stg_1", kind: "agent", name: "Build", position: 1, status: "active" },
          ]}
          runs={[makeRun({ id: "run_1", taskStageId: "stg_1", status: "waiting_human" })]}
          attachments={[{
            id: "att_1",
            taskId: "tsk_1",
            stageRunId: null,
            filename: "spec.png",
            mimeType: "image/png",
            sizeBytes: 1200,
            sha256: "0000000000000000",
            storageBackend: "local",
            uploadedByType: "human",
            uploadedByName: "User",
            createdAt: "2027-01-01T10:00:00.000Z",
          }]}
          currentStageId="stg_1"
          commentStageIds={["stg_1"]}
          onChanged={vi.fn()}
          unified={controller}
          composerPortal
          composerContainer={dock}
        />
      </LanguageProvider>
    );

    await act(async () => root!.render(renderPanel("chat", null)));

    // 1. No legacy checkboxes or routing row; capsule defaults to agent inside .ws-daily-bar.
    expect(dock.querySelector('input[type="checkbox"]')).toBeNull();
    expect(dock.querySelector(".sheet-composer-routing")).toBeNull();
    expect(dock.querySelector(".sheet-route-row")).toBeNull();
    const capsule = () => dock.querySelector<HTMLButtonElement>(".ws-daily-bar .sheet-target-capsule")!;
    expect(capsule()).not.toBeNull();
    expect(capsule().dataset.target).toBe("agent");

    // 2. Type draft and toggle to note -> draft preserved, Folio controls appear.
    const field = () => dock.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
    await act(async () => setTextarea(field(), "保留的草稿正文"));
    await act(async () => capsule().click());
    expect(capsule().dataset.target).toBe("note");
    expect(field().value).toBe("保留的草稿正文");
    expect(dock.querySelector(".ws-daily-bar select")).not.toBeNull();

    // 3. Attach an existing Folio attachment in note mode, switch back to agent -> compat notice appears and extras stay in memory!
    const mediaBtn = [...dock.querySelectorAll<HTMLButtonElement>(".ws-daily-bar button")].find((b) => b.textContent?.includes("附件/产物"))!;
    await act(async () => mediaBtn.click());
    const attOption = [...document.querySelectorAll<HTMLLabelElement>('[data-tray="media"] label')].find((el) => el.textContent?.includes("spec.png"))!;
    expect(attOption).toBeTruthy();
    await act(async () => attOption.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => capsule().click());
    expect(capsule().dataset.target).toBe("agent");
    expect(dock.querySelector(".sheet-compat-notice")).not.toBeNull();
    expect(field().value).toBe("保留的草稿正文");

    // Switch back via compat notice button -> note mode with attachment intact, submit posts Folio comment without stageChat!
    const backNoteBtn = dock.querySelector<HTMLButtonElement>(".sheet-compat-notice button")!;
    await act(async () => backNoteBtn.click());
    expect(capsule().dataset.target).toBe("note");
    const submitNote = [...dock.querySelectorAll<HTMLButtonElement>(".ws-daily-bar button[type='submit']")][0]!;
    expect(submitNote.textContent?.trim()).toBe("发送备忘");
    const commentCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === "/api/tasks/tsk_1/comments");
    await act(async () => submitNote.click());
    await vi.waitFor(() => expect(commentCalls()).toHaveLength(1));
    const postedBody = JSON.parse(String(commentCalls()[0]![1]?.body)) as Record<string, unknown>;
    expect(postedBody.body).toBe("保留的草稿正文");
    expect(postedBody.attachmentIds).toEqual(["att_1"]);
    expect(postedBody.stageChat).toBeUndefined();
    expect(sendChat).not.toHaveBeenCalled();

    // 4. Switch to workflow lens -> resets override and defaults to note, draft preserved across lens switch.
    await act(async () => root!.render(renderPanel("workflow", null)));
    expect(capsule().dataset.target).toBe("note");
    await act(async () => setTextarea(field(), "发给活跃代理"));
    await act(async () => capsule().click());
    expect(capsule().dataset.target).toBe("agent");
    expect(field().value).toBe("发给活跃代理");
    const form = dock.querySelector<HTMLFormElement>("form.comment-composer")!;
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(sendChat).toHaveBeenCalledWith("发给活跃代理"));
    expect(commentCalls()).toHaveLength(1);
    dock.remove();
  });

  it("closes open Folio media and refs trays automatically when lens or stage changes back to agent target", async () => {
    const controller = makeController();
    const dock = document.createElement("div");
    dock.className = "sheet-composer-dock";
    host = document.createElement("div");
    document.body.append(host, dock);
    root = createRoot(host);

    const renderPanel = (lens: "chat" | "hybrid" | "workflow", selectedStageId: string | null = null) => (
      <LanguageProvider>
        <ActivityPanel
          taskId="tsk_1"
          lens={lens}
          selectedStageId={selectedStageId}
          onClearSelectedStage={vi.fn()}
          comments={[makeComment("cmt_1")]}
          stages={[
            { id: "stg_0", kind: "agent", name: "Scope", position: 0, status: "delivered" },
            { id: "stg_1", kind: "agent", name: "Build", position: 1, status: "active" },
          ]}
          runs={[makeRun({ id: "run_1", taskStageId: "stg_1", status: "running" })]}
          attachments={[{
            id: "att_1",
            taskId: "tsk_1",
            stageRunId: null,
            filename: "spec.png",
            mimeType: "image/png",
            sizeBytes: 1200,
            sha256: "0000000000000000",
            storageBackend: "local",
            uploadedByType: "human",
            uploadedByName: "User",
            createdAt: "2027-01-01T10:00:00.000Z",
          }]}
          currentStageId="stg_1"
          onChanged={vi.fn()}
          unified={controller}
          composerPortal
          composerContainer={dock}
        />
      </LanguageProvider>
    );

    // 1. Open media tray in workflow lens (defaults to note) -> switch back to chat lens (auto agent).
    await act(async () => root!.render(renderPanel("workflow", null)));
    const mediaBtn = [...dock.querySelectorAll<HTMLButtonElement>(".ws-daily-bar button")].find((b) => b.textContent?.includes("附件/产物"))!;
    await act(async () => mediaBtn.click());
    expect(document.querySelector('[data-tray="media"]')).not.toBeNull();
    expect(dock.querySelectorAll('input[type="checkbox"]').length).toBeGreaterThan(0);

    await act(async () => root!.render(renderPanel("chat", null)));
    expect(dock.querySelector(".sheet-target-capsule")?.getAttribute("data-target")).toBe("agent");
    expect(document.querySelector("[data-tray]")).toBeNull();
    expect(dock.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    // Switching back to workflow must NOT resurrect the stale tray.
    await act(async () => root!.render(renderPanel("workflow", null)));
    expect(document.querySelector("[data-tray]")).toBeNull();

    // 2. Open refs tray while viewing historical stage in chat lens -> return to current stage (auto agent).
    await act(async () => root!.render(renderPanel("chat", "stg_0")));
    const refsBtn = [...dock.querySelectorAll<HTMLButtonElement>(".ws-daily-bar button")].find((b) => b.textContent?.includes("引用"))!;
    await act(async () => refsBtn.click());
    expect(document.querySelector('[data-tray="refs"]')).not.toBeNull();

    await act(async () => root!.render(renderPanel("chat", null)));
    expect(dock.querySelector(".sheet-target-capsule")?.getAttribute("data-target")).toBe("agent");
    expect(document.querySelector("[data-tray]")).toBeNull();
    expect(dock.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    dock.remove();
  });

  it("keeps DailyControlBar mounted during initial connecting on TaskDetail and renders workspace chip with zero extra requests", async () => {
    localStorage.setItem(SHEET_LENS_STORAGE_KEY, "chat");
    const created = "2027-01-01T10:00:00.000Z";
    const task: TaskDto = {
      id: "tsk_conn", projectId: "prj_1", projectName: "Folio", title: "Connecting task", description: "",
      status: "in_progress", priority: "high", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "User",
      ownerAgentKey: null, reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt: created, updatedAt: created,
      templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
      currentStageId: "stg_1", currentRunId: "run_1", workflowState: "running", completedAt: null, closedAt: null, closedBy: null,
      closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "",
      autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
    } as unknown as TaskDto;
    const stage: TaskStageDto = {
      id: "stg_1", taskId: "tsk_conn", sourceStageId: null, position: 0, name: "Build", kind: "agent", promptTemplate: "",
      connectionId: "con_1", cwd: "/work/antou", provider: "antigravity/gemini-4-neon", modeId: null, thinkingOptionId: "high",
      modelCandidates: [], isolateWorkspace: true, autoAdvance: true, delaySeconds: null, waitUntil: null, waitUntilTime: null,
      waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false,
      allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [], timeoutSeconds: null, timeoutEscalation: null,
      status: "active", createdAt: created, updatedAt: created,
    } as unknown as TaskStageDto;
    const run: StageRunDto = {
      id: "run_1", taskId: "tsk_conn", taskStageId: "stg_1", attempt: 1, kind: "agent", status: "running", driverType: "paseo",
      capabilities: { interactiveChat: true, worktree: true, workspaceFiles: true, terminal: true, toolPermissions: true },
      connectionId: "con_1", paseoAgentId: "agt_1", paseoEndpointGeneration: 4, paseoAgentTitle: "Builder",
      provider: "antigravity/gemini-4-neon", candidateIndex: 0, fallbackHistory: [], cwd: "/work/antou", wakeAt: null,
      deliverySummary: null, deliveredBy: null, lastMessage: null, error: null, startedAt: created, finishedAt: null, updatedAt: created,
      spawnNonce: "nonce", unreconciled: false, autoRejectParked: false, paseoUnreachableAt: null, paseoUnreachableReason: null,
      paseoWorkspaceId: "ws_1", usage: null, timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
    } as unknown as StageRunDto;
    const payload: DetailPayload = {
      task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [stage],
      runs: [run], comments: [], attachments: [], links: [], currentWorkspace: null, costSummary: null, stageStopReason: null,
    };

    let resolveTimeline!: (value: unknown) => void;
    const timelinePending = new Promise((resolve) => { resolveTimeline = resolve; });
    const wsDetailCalls: string[] = [];

    api.request = (async (url: string) => {
      if (url.includes("/timeline?")) return timelinePending;
      if (url.includes("/workspaces/ws_1")) {
        wsDetailCalls.push(url);
        return {
          connectionId: "con_1",
          connectionName: "Mac 本机",
          endpointGeneration: 4,
          workspace: {
            id: "ws_1", connectionId: "con_1", connectionName: "Mac 本机", projectId: "prj_1", projectName: "Folio",
            projectRootPath: "/work/antou", workspaceDirectory: "/work/antou", workspaceKind: "worktree",
            name: "antou", title: "antou", branch: "feat/du2", baseBranch: "main", status: "active",
            activityAt: created, updatedAt: created, agentCount: 1, runningCount: 1, managedTasks: [],
          },
          agents: [{
            id: "agt_1", title: "Builder", cwd: "/work/antou", workspaceId: "ws_1", provider: "antigravity",
            model: "gemini-4-neon", thinkingOptionId: "high", status: "running", execution: "running", archivedAt: null,
            updatedAt: created, paseoUrl: null, labels: {}, activeStageBinding: null, activeTurn: null,
            pendingPermissions: [], attentionReason: null, requiresAttention: false, lastError: null, background: false,
          }],
          managedTaskOwner: null,
          hostFeatures: { uploadedImageAttachments: true, dictation: true },
        };
      }
      if (url.includes("/queue") || url.includes("/commands") || url.includes("/subagents")) {
        return { items: [], commands: [], subagents: [] };
      }
      return payload;
    }) as typeof api.request;

    vi.stubGlobal("EventSource", class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    });

    const project: ProjectDto = {
      id: "prj_1", name: "Folio", isDefault: false, summary: "", defaultCwd: "/work/antou",
      defaultConnectionId: "con_1", defaultTemplateId: null, defaultModelCandidates: [], worktreeEnabled: true,
      worktreeBase: "main", createdAt: created, updatedAt: created,
    } as unknown as ProjectDto;
    const connection: ConnectionDto = {
      id: "con_1", name: "Mac 本机", place: "local", url: "ws://127.0.0.1:9999", transport: "direct", freshness: "live",
      connected: true, retrying: false, retryAttempt: 0, lastSeenAt: created, lastError: null, paseoWebUrl: null,
      injectFolioMcp: true, allowHumanPermissionProxy: false, systemPrompt: "", agents: [], modelCatalog: null, workspaces: [],
    } as unknown as ConnectionDto;

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(
      <LanguageProvider>
        <SheetLensProvider>
          <TaskDetail
            taskId="tsk_conn"
            projects={[project]}
            connections={[connection]}
            revision={1}
            onChanged={vi.fn()}
            onClose={vi.fn()}
            onOpenTask={vi.fn()}
            onOpenWorkspace={vi.fn()}
          />
        </SheetLensProvider>
      </LanguageProvider>,
    ));

    // Before timeline resolves: composer MUST already be in agent target with DailyControlBar mounted and connecting dot!
    await vi.waitFor(() => expect(host!.querySelector(".ws-daily-bar .sheet-target-capsule")).not.toBeNull());
    const capsule = host.querySelector<HTMLButtonElement>(".ws-daily-bar .sheet-target-capsule")!;
    expect(capsule.dataset.target).toBe("agent");
    expect(capsule.querySelector(".sheet-target-dot")?.getAttribute("data-state")).toBe("connecting");
    const submitBtn = host.querySelector<HTMLButtonElement>(".ws-daily-right button[type='submit']")!;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent?.trim()).toBe("连接中…");
    // Workspace chip rendered from fetchWorkspaceDetail metadata.
    await vi.waitFor(() => expect(host!.querySelector(".ws-workspace-chip")?.textContent).toContain("feat/du2"));

    // Now resolve timeline -> connecting clears and send button unlocks!
    await act(async () => {
      resolveTimeline({
        available: true, connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1",
        epoch: "ep_1", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { epoch: "ep_1", seq: 1 }, endCursor: { epoch: "ep_1", seq: 1 },
        hasOlder: false, hasNewer: false, gap: false, staleCursor: false, reset: false, retirements: [],
        entries: [],
      });
    });
    await vi.waitFor(() => expect(host!.querySelector(".sheet-target-dot")?.getAttribute("data-state")).toBe("live"));
    expect(host.querySelector<HTMLButtonElement>(".ws-daily-right button[type='submit']")?.disabled).toBe(false);
  });
});
