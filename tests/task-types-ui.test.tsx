// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";
import { CreateDialog } from "../client/src/features/create/create-dialog.js";
import { TaskTypesSettingsSection } from "../client/src/features/settings/task-types-settings.js";
import { projectFreeSessions } from "../client/src/features/board/free-sessions.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto, TaskTypeDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(node: ReactElement, language: "zh-CN" | "en" = "zh-CN") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("folio.interface-language", language);
  const host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
  act(() => {
    view?.render(createElement(LanguageProvider, null, node));
  });
}

const sampleTypes: TaskTypeDto[] = [
  { id: "tt_feature", builtinKey: "feature", name: "需求", isCustomName: false, enabled: true, disabledAt: null, sortOrder: 10, taskCount: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  { id: "tt_bug", builtinKey: "bug", name: "缺陷", isCustomName: false, enabled: false, disabledAt: "2026-01-02T00:00:00.000Z", sortOrder: 20, taskCount: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" },
  { id: "tt_custom", builtinKey: null, name: "发布", isCustomName: true, enabled: true, disabledAt: null, sortOrder: 60, taskCount: 0, createdAt: "2026-01-03T00:00:00.000Z", updatedAt: "2026-01-03T00:00:00.000Z" },
];

const sampleProject: ProjectDto = {
  id: "prj_1",
  name: "Folio",
  summary: "",
  defaultTemplateId: null,
  defaultConnectionId: null,
  defaultCwd: "",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  archivedAt: null,
  maxConcurrency: 0,
  isDefault: false,
  worktreeBase: null,
  worktreeEnabled: true,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  counts: { backlog: 0, in_progress: 1, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
};

function makeTask(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "修复筛选",
    description: "",
    status: "in_progress",
    priority: "high",
    taskTypeId: "tt_bug",
    taskType: { id: "tt_bug", builtinKey: "bug", name: "缺陷", isCustomName: false, enabled: false },
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    stageCount: 0,
    linkCount: 0,
    ...partial,
  };
}

describe("task types UI", () => {
  it("renders neutral task type metadata in board cards and list rows, and hides free sessions under any type filter", () => {
    mount(createElement(Board, {
      tasks: [makeTask()],
      projects: [sampleProject],
      taskTypes: sampleTypes,
      projectId: "",
      status: "",
      taskTypeId: "tt_bug",
      onlyWaiting: false,
      onlyFinished: false,
      priority: "",
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onTaskType: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
    }));
    const card = document.querySelector(".task-card[data-task-id='tsk_1']")!;
    expect(card.querySelector(".task-card-type")?.textContent).toBe("缺陷");
    expect(card.querySelectorAll(".chip").length).toBeLessThanOrEqual(2);
    expect(document.querySelector(".filter-bar .chip-remove")?.textContent).toContain("缺陷（已停用）");

    // In English, unmodified built-in flips to Feature
    view?.unmount();
    mount(createElement(Board, {
      tasks: [makeTask({ taskTypeId: "tt_feature", taskType: { id: "tt_feature", builtinKey: "feature", name: "需求", isCustomName: false, enabled: true } })],
      projects: [sampleProject],
      taskTypes: sampleTypes,
      projectId: "",
      status: "",
      taskTypeId: "",
      onlyWaiting: false,
      onlyFinished: false,
      priority: "",
      inboxCount: 0,
      query: "",
      mode: "list",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onTaskType: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
    }), "en");
    expect(document.querySelector(".task-list .task-row-meta")?.textContent).toBe("Folio · Feature");

    // Free sessions hidden when filtering by specific type or "none"
    const conn: ConnectionDto = {
      id: "con_1",
      name: "Host",
      url: "https://example.test",
      transport: "direct",
      place: "local",
      hasPassword: false,
      hasRelayKey: false,
      watchEnabled: false,
      injectFolioMcp: true,
      systemPrompt: "",
      connection: "connected",
      subscription: "healthy",
      freshness: "live",
      observedAt: "2026-01-01T00:00:00.000Z",
      retrying: false,
      nextRetryAt: null,
      retryAttempt: 0,
      lastError: null,
      compatWarning: null,
      agents: [{
        id: "agt_free",
        title: "Free",
        cwd: "/tmp",
        provider: "p",
        model: "m",
        status: "idle",
        execution: "idle",
        activeTurn: null,
        pendingPermissions: [],
        labels: {},
        archivedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activeStageBinding: null,
        paseoUrl: null,
        attentionReason: null,
        requiresAttention: false,
        lastError: null,
        background: false,
        workspaceId: null,
        snapshot: "live",
        label: "m",
      }],
      modelCatalog: null,
    };
    expect(projectFreeSessions({ connections: [conn], projects: [sampleProject], enabled: true, filters: { projectId: "", status: "", priority: "", taskTypeId: "", onlyWaiting: false, onlyFinished: false, query: "" } })).toHaveLength(1);
    expect(projectFreeSessions({ connections: [conn], projects: [sampleProject], enabled: true, filters: { projectId: "", status: "", priority: "", taskTypeId: "none", onlyWaiting: false, onlyFinished: false, query: "" } })).toHaveLength(0);
    expect(projectFreeSessions({ connections: [conn], projects: [sampleProject], enabled: true, filters: { projectId: "", status: "", priority: "", taskTypeId: "tt_feature", onlyWaiting: false, onlyFinished: false, query: "" } })).toHaveLength(0);
  });

  it("shows disabled current type in PropertiesPanel and only enabled types in CreateDialog", () => {
    mount(createElement(PropertiesPanel, {
      task: makeTask(),
      stages: [],
      projects: [sampleProject],
      taskTypes: sampleTypes,
      connections: [],
      associations: [],
      dispatches: [],
      idempotencyKey: "k1",
      onChanged: () => {},
    }));
    expect(document.body.textContent).toContain("缺陷（已停用）");

    act(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => b.textContent === "编辑属性")!;
      btn.click();
    });
    const select = document.querySelector<HTMLSelectElement>("select[name='taskTypeId']")!;
    const options = [...select.querySelectorAll("option")].map((o) => ({ value: o.value, label: o.textContent }));
    expect(options).toEqual([
      { value: "", label: "未设置" },
      { value: "tt_bug", label: "缺陷（已停用）" },
      { value: "tt_feature", label: "需求" },
      { value: "tt_custom", label: "发布" },
    ]);

    view?.unmount();
    mount(createElement(CreateDialog, {
      kind: "task",
      projects: [sampleProject],
      taskTypes: sampleTypes,
      defaultProjectId: "prj_1",
      templates: [],
      templateResource: { loaded: true, error: null, retry: () => {} },
      connections: [],
      onClose: () => {},
      onRefresh: () => {},
      onCreated: () => {},
    }));
    const typeSelect = document.querySelector<HTMLSelectElement>("select[aria-label='类型']")!;
    const createValues = [...typeSelect.querySelectorAll("option")].map((o) => o.value);
    expect(createValues).toEqual(["", "tt_feature", "tt_custom"]);
  });

  it("loads task types in settings and exposes no delete action", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ taskTypes: sampleTypes }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    mount(createElement(TaskTypesSettingsSection, { onExpired: () => {} }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector("#settings-task-types")?.textContent).toContain("需求");
    expect(document.querySelector("#settings-task-types")?.textContent).toContain("已停用");
    const buttons = [...document.querySelectorAll("#settings-task-types button")].map((b) => b.textContent);
    expect(buttons.some((label) => label?.includes("删除"))).toBe(false);
  });
});
