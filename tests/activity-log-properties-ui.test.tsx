// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityDto } from "../shared/dto/collaboration.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityLogSection } from "../client/src/views/detail/activity-log.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeActivity(id: string, kind: string, body: string, minute: number): ActivityDto {
  return {
    id,
    taskId: "tsk_1",
    kind,
    actorType: "system",
    actorName: "Folio",
    body,
    createdAt: new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString(),
  };
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "Test task",
    description: "",
    acceptanceCriteria: "",
    priority: "none",
    status: "in_progress",
    workflowState: "running",
    templateId: null,
    currentStageId: null,
    currentRunId: null,
    maxRejects: 3,
    autoRejectCount: 0,
    nextAction: "",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    reuseStageAgent: true,
    archiveWorkspaceOnWorkflowComplete: true,
    worktreeEnabled: null,
    worktreeBase: null,
    closedBy: null,
    closedAt: null,
    closeReason: null,
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T09:00:00.000Z",
    ...overrides,
  } as TaskDto;
}

const projects: ProjectDto[] = [
  { id: "prj_1", name: "Folio", isDefault: true, defaultTemplateId: null, worktreeEnabled: true, worktreeBase: null } as ProjectDto,
];

function makeStage(): TaskStageDto {
  return {
    id: "stg_1",
    taskId: "tsk_1",
    sourceStageId: null,
    position: 0,
    name: "实现",
    kind: "agent",
    status: "active",
    autoAdvance: true,
    promptTemplate: "",
    connectionId: null,
    cwd: null,
    delayMinutes: null,
    timeoutMinutes: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSetupProposal: false,
    concurrencyLimit: null,
    concurrencyKey: null,
    defaultRejectStageId: null,
    candidateModels: [],
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T09:00:00.000Z",
  } as unknown as TaskStageDto;
}

async function mount(node: React.ReactNode, language: "zh-CN" | "en" = "zh-CN") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  host.className = "content";
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(LanguageProvider, null, node)));
  return host;
}

describe("ActivityLogSection in PropertiesPanel", () => {
  it("renders collapsed by default with empty count and empty notice when expanded", async () => {
    await mount(createElement(ActivityLogSection, { activity: [] }), "zh-CN");
    const outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer).not.toBeNull();
    expect(outer.open).toBe(false);
    expect(outer.querySelector(".ui-disclosure-title")?.textContent).toBe("活动记录");
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("0 条");

    await act(async () => { outer.querySelector("summary")!.click(); });
    expect(outer.open).toBe(true);
    expect(outer.textContent).toContain("暂无活动记录。");
  });

  it("formats counts and singular/plural alert counts in zh-CN and en", async () => {
    const oneAlert: ActivityDto[] = [
      makeActivity("a1", "created", "创建任务", 1),
      makeActivity("a2", "awaiting_delivery", "停下未交付", 2),
    ];
    await mount(createElement(ActivityLogSection, { activity: oneAlert }), "en");
    let outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.querySelector(".ui-disclosure-title")?.textContent).toBe("Activity log");
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("2 · 1 alert");

    await act(async () => root?.unmount());
    document.body.replaceChildren();

    const twoAlerts: ActivityDto[] = [
      ...oneAlert,
      makeActivity("a3", "stage_rejected", "打回重做", 3),
    ];
    await mount(createElement(ActivityLogSection, { activity: twoAlerts }), "en");
    outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("3 · 2 alerts");

    await act(async () => root?.unmount());
    document.body.replaceChildren();

    await mount(createElement(ActivityLogSection, { activity: twoAlerts }), "zh-CN");
    outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("3 条 · 含 2 条异常/提醒");

    await act(async () => root?.unmount());
    document.body.replaceChildren();

    await mount(createElement(ActivityLogSection, { activity: [makeActivity("a0", "created", "创建任务", 1)] }), "zh-CN");
    outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("1 条");
  });

  it("stays visible at the bottom of PropertiesPanel for unbound, running, completed, closed, and editing states", async () => {
    const activity = [
      makeActivity("a1", "paseo_workspace_archived", "已归档 Workspace", 1),
      makeActivity("a2", "execution_error", "执行失败", 2),
    ];
    const cases: Array<{ label: string; task: TaskDto; stages: TaskStageDto[] }> = [
      { label: "unbound", task: makeTask({ status: "backlog", workflowState: "idle" }), stages: [] },
      { label: "running", task: makeTask({ status: "in_progress", workflowState: "running" }), stages: [makeStage()] },
      { label: "completed", task: makeTask({ status: "done", workflowState: "completed" }), stages: [makeStage()] },
      { label: "closed", task: makeTask({ status: "closed", workflowState: "closed", closedBy: "User", closedAt: "2026-12-20T10:00:00.000Z", closeReason: "no longer needed" }), stages: [makeStage()] },
    ];

    for (const item of cases) {
      await mount(createElement(PropertiesPanel, {
        task: item.task,
        stages: item.stages,
        projects,
        connections: [],
        associations: [],
        dispatches: [],
        activity,
        idempotencyKey: "k",
        onChanged: () => {},
      }), "zh-CN");

      const section = document.querySelector("section.section")!;
      expect(section.lastElementChild?.classList.contains("activity-log"), item.label).toBe(true);
      const outer = section.querySelector<HTMLDetailsElement>(".activity-log")!;
      expect(outer.open, item.label).toBe(false);
      expect(outer.querySelector(".ui-disclosure-meta")?.textContent, item.label).toBe("2 条 · 含 1 条异常/提醒");

      if (item.label === "running") {
        const editBtn = [...section.querySelectorAll("button")].find((btn) => btn.textContent === "编辑属性")!;
        await act(async () => editBtn.click());
        expect(section.lastElementChild?.classList.contains("activity-log")).toBe(true);
      }

      await act(async () => root?.unmount());
      document.body.replaceChildren();
    }
  });

  it("paginates older slots with scroll anchoring on the outer container and counts alerts across all entries", async () => {
    const activity: ActivityDto[] = [
      makeActivity("alert_old", "stage_rejected", "早期打回", 0),
      ...Array.from({ length: 24 }, (_, index) =>
        makeActivity(`imp_${index}`, "custom_event", `事件 #${index + 1}`, index + 1),
      ),
    ];
    const host = await mount(createElement(ActivityLogSection, { activity }), "zh-CN");
    const outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("25 条 · 含 1 条异常/提醒");

    await act(async () => { outer.querySelector("summary")!.click(); });
    expect(outer.querySelectorAll(".activity-log-list > .activity-flow")).toHaveLength(20);
    expect(outer.querySelector(".inbox-earlier")?.textContent).toContain("还有 5 条");

    let reads = 0;
    Object.defineProperty(host, "scrollHeight", { configurable: true, get: () => (reads++ === 0 ? 800 : 1100) });
    host.scrollTop = 40;
    await act(async () => { outer.querySelector<HTMLButtonElement>(".inbox-earlier")!.click(); });
    expect(outer.querySelectorAll(".activity-log-list > .activity-flow")).toHaveLength(25);
    expect(outer.querySelector(".inbox-earlier")).toBeNull();
    expect(host.scrollTop).toBe(340);
    expect(outer.textContent).toContain("早期打回");
    expect(outer.querySelector("button")).toBeNull();
  });

  it("resets collapsed state and window size when switching task key inside PropertiesPanel", async () => {
    const many = Array.from({ length: 22 }, (_, index) =>
      makeActivity(`m_${index}`, "custom_event", `事件 ${index}`, index),
    );
    const host = await mount(createElement(PropertiesPanel, {
      task: makeTask({ id: "tsk_a" }),
      stages: [makeStage()],
      projects,
      connections: [],
      associations: [],
      dispatches: [],
      activity: many,
      idempotencyKey: "k",
      onChanged: () => {},
    }), "zh-CN");
    let outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    await act(async () => { outer.querySelector("summary")!.click(); });
    await act(async () => { outer.querySelector<HTMLButtonElement>(".inbox-earlier")!.click(); });
    expect(outer.open).toBe(true);
    expect(outer.querySelectorAll(".activity-log-list > .activity-flow")).toHaveLength(22);

    await act(async () => root?.render(createElement(LanguageProvider, null, createElement(PropertiesPanel, {
      task: makeTask({ id: "tsk_b" }),
      stages: [makeStage()],
      projects,
      connections: [],
      associations: [],
      dispatches: [],
      activity: many,
      idempotencyKey: "k",
      onChanged: () => {},
    }))));
    outer = host.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.open).toBe(false);
    await act(async () => { outer.querySelector("summary")!.click(); });
    expect(outer.querySelectorAll(".activity-log-list > .activity-flow")).toHaveLength(20);
  });
});
