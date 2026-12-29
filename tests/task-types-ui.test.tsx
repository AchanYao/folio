// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";
import { CreateDialog } from "../client/src/features/create/create-dialog.js";
import { TaskTypesSettingsSection } from "../client/src/features/settings/task-types-settings.js";
import { projectFreeSessions } from "../client/src/features/board/free-sessions.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto, TaskTypeDto } from "../shared/dto/task.js";
import { TASK_TYPE_MAX_COUNT } from "../shared/task-types.js";

let view: Root | null = null;

afterEach(async () => {
  await act(async () => view?.unmount());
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

type TaskTypeRequest = { url: string; method: string; body?: unknown };

async function mountTaskTypeSettings(respond: (request: TaskTypeRequest) => Response | Promise<Response> = () => Response.json({ taskTypes: sampleTypes })) {
  const requests: TaskTypeRequest[] = [];
  const onExpired = vi.fn();
  const onChanged = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const request: TaskTypeRequest = { url, method: init?.method ?? "GET" };
    if (typeof init?.body === "string") request.body = JSON.parse(init.body);
    requests.push(request);
    return respond(request);
  }));
  await act(async () => mount(<><LanguageSelect /><TaskTypesSettingsSection onExpired={onExpired} onChanged={onChanged} /></>));
  const section = document.querySelector<HTMLElement>("#settings-task-types")!;
  const addInput = section.querySelector<HTMLInputElement>('input[name="taskTypeName"]')!;
  return { section, addInput, requests, onExpired, onChanged };
}

it.each(["success", "bilingual error"])("keeps the first task-type load in flight across a language switch (%s)", async (outcome) => {
  const first = Promise.withResolvers<Response>();
  let loadCount = 0;
  const { section, requests } = await mountTaskTypeSettings(() => ++loadCount === 1 ? first.promise : Response.json({ taskTypes: [] }));
  const select = document.querySelector<HTMLSelectElement>(".language-select")!;
  await act(async () => {
    select.value = "en";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => first.resolve(outcome === "success" ? Response.json({ taskTypes: sampleTypes }) : Response.json({ error: {
    code: "unavailable", message: "暂时无法加载任务类型。", translations: {
      "zh-CN": { message: "暂时无法加载任务类型。" }, en: { message: "Task types are temporarily unavailable." },
    },
  } }, { status: 503 })));
  if (outcome === "success") {
    expect(section.querySelector(".settings-task-type-name")?.textContent).toBe("Feature");
  } else {
    expect(section.querySelector("[role='alert']")?.textContent).toBe("Task types are temporarily unavailable.");
  }
  expect(requests).toEqual([{ url: "/api/task-types", method: "GET" }]);
});

function typeTaskTypeName(field: HTMLInputElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function clickTaskTypeButton(container: Element, label: string) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing task type action: ${label}`);
  return act(async () => button.click());
}

function taskTypeRow(section: HTMLElement, label: string) {
  const row = [...section.querySelectorAll("li")].find((item) => item.querySelector(".settings-task-type-name")?.textContent === label);
  if (!row) throw new Error(`Missing task type: ${label}`);
  return row;
}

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
    const load = Promise.withResolvers<Response>();
    const { section, requests } = await mountTaskTypeSettings(() => load.promise);
    expect(requests).toEqual([{ url: "/api/task-types", method: "GET" }]);
    expect(section.textContent).not.toContain("还没有任务类型。");
    expect(section.querySelector("[role='alert']")).toBeNull();
    expect(section.querySelector(".settings-task-type-name")).toBeNull();

    await act(async () => load.resolve(Response.json({ taskTypes: sampleTypes })));
    expect([...section.querySelectorAll(".settings-task-type-name")].map((item) => item.textContent)).toEqual(["需求", "缺陷", "发布"]);
    expect(taskTypeRow(section, "缺陷").textContent).toContain("已停用");
    const buttons = [...section.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons.some((label) => label?.includes("删除"))).toBe(false);
  });

  it("shows the first load failure and replaces it with the empty state after Retry", async () => {
    let first = true;
    const { section, requests, onExpired } = await mountTaskTypeSettings(() => {
      if (!first) return Response.json({ taskTypes: [] });
      first = false;
      return Response.json({ error: { code: "unavailable", message: "无法连接任务类型服务。" } }, { status: 503 });
    });
    expect(section.querySelector("[role='alert']")?.textContent).toBe("无法连接任务类型服务。");
    expect(section.textContent).not.toContain("还没有任务类型。");
    await clickTaskTypeButton(section, "重试");
    expect(requests).toEqual([
      { url: "/api/task-types", method: "GET" },
      { url: "/api/task-types", method: "GET" },
    ]);
    expect(section.querySelector("[role='alert']")).toBeNull();
    expect(section.textContent).toContain("还没有任务类型。");
    expect(onExpired).not.toHaveBeenCalled();
  });

  it.each([
    ["   ", "任务类型名称不能为空。"],
    ["类".repeat(33), "任务类型名称不能超过 32 个字符。"],
    ["发\u0001布", "任务类型名称不能包含换行或控制字符。"],
  ])("rejects an invalid new name %j without posting", async (name, message) => {
    const { section, addInput, requests } = await mountTaskTypeSettings();
    const hint = addInput.getAttribute("aria-describedby")!;
    expect(addInput.id).not.toBe("");
    expect(addInput.labels?.[0]?.textContent).toBe("新增任务类型");
    expect(document.getElementById(hint)?.textContent).toBe(`共 3 / ${TASK_TYPE_MAX_COUNT} 个类型`);
    await typeTaskTypeName(addInput, name);
    await clickTaskTypeButton(section, "新增");
    const alert = addInput.form!.querySelector("[role='alert']")!;
    expect(alert.textContent).toBe(message);
    expect(alert.id).not.toBe("");
    expect(addInput.getAttribute("aria-invalid")).toBe("true");
    expect(addInput.getAttribute("aria-describedby")).toBe(`${hint} ${alert.id}`);
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("disables creation when the catalog is at its limit", async () => {
    const seed = sampleTypes[2]!;
    const { addInput, requests } = await mountTaskTypeSettings(() => Response.json({
      taskTypes: Array.from({ length: TASK_TYPE_MAX_COUNT }, (_, index) => ({ ...seed, id: `tt_limit_${index}`, name: `类型 ${index}` })),
    }));
    const button = addInput.form!.querySelector("button")!;
    expect(addInput.disabled).toBe(true);
    expect(button.disabled).toBe(true);
    expect(addInput.form!.textContent).toContain(`任务类型数量已达上限（${TASK_TYPE_MAX_COUNT} 个）。`);
    await act(async () => button.click());
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("posts a new type and displays the server name after existing types", async () => {
    const created = { ...sampleTypes[2]!, id: "tt_release_notes", name: "发布说明" };
    const { section, addInput, requests, onChanged } = await mountTaskTypeSettings(({ method }) => method === "GET"
      ? Response.json({ taskTypes: sampleTypes })
      : Response.json({ taskType: created }, { status: 201 }));
    await typeTaskTypeName(addInput, " 发布说明 ");
    await clickTaskTypeButton(section, "新增");
    expect(requests.slice(1)).toEqual([{ url: "/api/task-types", method: "POST", body: { name: " 发布说明 " } }]);
    expect([...section.querySelectorAll(".settings-task-type-name")].map((item) => item.textContent)).toEqual(["需求", "缺陷", "发布", "发布说明"]);
    expect(addInput.value).toBe("");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps rename validation linked to the editor, discards a cancelled draft, and patches only the chosen row", async () => {
    const renamed = { ...sampleTypes[2]!, name: "发布计划" };
    const { section, requests, onChanged } = await mountTaskTypeSettings(({ method }) => method === "GET"
      ? Response.json({ taskTypes: sampleTypes })
      : Response.json({ taskType: renamed }));
    const row = taskTypeRow(section, "发布");
    await clickTaskTypeButton(row, "改名");
    const editor = row.querySelector("input")!;
    expect(editor.id).not.toBe("");
    expect(editor.getAttribute("aria-label")).toBe("改名");
    expect(editor.value).toBe("发布");
    await typeTaskTypeName(editor, "  ");
    await clickTaskTypeButton(row, "保存");
    const alert = row.querySelector("[role='alert']")!;
    expect(alert.textContent).toBe("任务类型名称不能为空。");
    expect(alert.id).not.toBe("");
    expect(editor.getAttribute("aria-invalid")).toBe("true");
    expect(editor.getAttribute("aria-describedby")).toBe(alert.id);

    await clickTaskTypeButton(row, "取消");
    expect(row.querySelector("input")).toBeNull();
    expect(row.textContent).toContain("发布");
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
    await clickTaskTypeButton(row, "改名");
    const reopened = row.querySelector("input")!;
    expect(reopened.id).toBe(editor.id);
    expect(reopened.value).toBe("发布");
    expect(reopened.hasAttribute("aria-invalid")).toBe(false);
    await typeTaskTypeName(reopened, "发布计划");
    await clickTaskTypeButton(row, "保存");
    expect(requests.slice(1)).toEqual([{ url: "/api/task-types/tt_custom", method: "PATCH", body: { name: "发布计划" } }]);
    expect([...section.querySelectorAll(".settings-task-type-name")].map((item) => item.textContent)).toEqual(["需求", "缺陷", "发布计划"]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "需求", id: "tt_feature", action: "停用", nextAction: "恢复", enabled: false },
    { name: "缺陷", id: "tt_bug", action: "恢复", nextAction: "停用", enabled: true },
  ])("$action $name via PATCH without changing other rows", async ({ name, id, action, nextAction, enabled }) => {
    const original = sampleTypes.find((item) => item.id === id)!;
    const { section, requests, onChanged } = await mountTaskTypeSettings(({ method }) => method === "GET"
      ? Response.json({ taskTypes: sampleTypes })
      : Response.json({ taskType: { ...original, enabled } }));
    const row = taskTypeRow(section, name);
    const other = taskTypeRow(section, enabled ? "需求" : "缺陷");
    const otherBefore = other.textContent;
    await clickTaskTypeButton(row, action);
    expect(requests.slice(1)).toEqual([{ url: `/api/task-types/${id}`, method: "PATCH", body: { enabled } }]);
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["改名", nextAction]);
    expect(other.textContent).toBe(otherBefore);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it.each(["load", "add", "rename", "toggle"] as const)("routes a %s 401 to the component expiry callback", async (action) => {
    const { section, addInput, requests, onChanged, onExpired } = await mountTaskTypeSettings(({ method }) => method === "GET" && action !== "load"
      ? Response.json({ taskTypes: sampleTypes })
      : Response.json({ error: { code: "session_expired", message: "会话已过期。" } }, { status: 401 }));
    if (action === "add") {
      await typeTaskTypeName(addInput, "修订");
      await clickTaskTypeButton(section, "新增");
    } else if (action === "rename") {
      const row = taskTypeRow(section, "发布");
      await clickTaskTypeButton(row, "改名");
      await typeTaskTypeName(row.querySelector("input")!, "修订");
      await clickTaskTypeButton(row, "保存");
    } else if (action === "toggle") {
      await clickTaskTypeButton(taskTypeRow(section, "发布"), "停用");
    }
    expect(requests.map(({ method }) => method)).toEqual(action === "load" ? ["GET"] : ["GET", action === "add" ? "POST" : "PATCH"]);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
    expect(section.querySelector("[role='alert']")).toBeNull();
  });

  it.each(["add", "toggle"] as const)("shows a non-401 %s error without changing the catalog", async (action) => {
    const { section, addInput, onChanged, onExpired } = await mountTaskTypeSettings(({ method }) => method === "GET"
      ? Response.json({ taskTypes: sampleTypes })
      : Response.json({ error: { code: "conflict", message: "任务类型已在别处修改。" } }, { status: 409 }));
    if (action === "add") {
      await typeTaskTypeName(addInput, "新增草稿");
      await clickTaskTypeButton(section, "新增");
      expect(addInput.value).toBe("新增草稿");
      expect(addInput.form!.querySelector("[role='alert']")?.textContent).toBe("任务类型已在别处修改。");
    } else {
      const row = taskTypeRow(section, "发布");
      await clickTaskTypeButton(row, "停用");
      expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["改名", "停用"]);
      expect(section.querySelector("[role='alert']")?.textContent).toBe("任务类型已在别处修改。");
    }
    expect([...section.querySelectorAll(".settings-task-type-name")].map((item) => item.textContent)).toEqual(["需求", "缺陷", "发布"]);
    expect(onExpired).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
