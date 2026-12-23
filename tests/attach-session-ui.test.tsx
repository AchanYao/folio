// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Agents } from "../client/src/views/agents.js";
import { AttachSessionDialog } from "../client/src/views/detail/attach-session.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import type { AgentViewDto, ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

it("keeps the host page read-only and does not offer a session bind button", async () => {
  const calls: string[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === "/api/projects") return { projects: [{ id: "prj_1", name: "Folio", defaultTemplateId: "tpl_1" }] };
    if (path === "/api/tasks?projectId=prj_1") return { tasks: [{ id: "tsk_1", title: "待关联", status: "backlog", workflowState: "idle", currentRunId: null, stageCount: 0, templateId: "tpl_1" }] };
    if (path === "/api/tasks/tsk_1") return { task: { id: "tsk_1", templateId: "tpl_1", workflowState: "idle" }, stages: [] };
    if (path === "/api/templates") return { templates: [{ id: "tpl_1", name: "开发流", stages: [{ id: "stg_dev", name: "开发", kind: "agent", position: 1 }, { id: "stg_plan", name: "立项", kind: "agent", position: 0 }] }] };
    throw new Error(`unexpected ${path}`);
  });
  localStorage.setItem("folio.interface-language", "zh-CN");
  const free = viewAgent(sampleAgent({ id: "free-1", title: "游离会话", status: "idle", pendingPermissions: [], labels: {} }));
  const bound = viewAgent(sampleAgent({ id: "bound-1", title: "已绑会话", status: "idle" }), {
    activeStageBinding: { taskId: "tsk_9", taskTitle: "已有任务", stageId: "stg_9", stageName: "审查", runId: "run_9" },
  });
  const running = viewAgent(sampleAgent({ id: "run-1", title: "正在跑", status: "running" }));
  await render(<LanguageProvider><Agents connections={[host([free, bound, running])]} tokens={[]} onChange={() => undefined} /></LanguageProvider>);

  expect(button("关联到阶段")).toBeUndefined();
  expect(button("Link to stage")).toBeUndefined();
  expect(text()).toContain("已关联任务阶段");
  expect(text()).toContain("已有任务 · 审查");
  expect(document.querySelector("textarea, input[type=text][placeholder*='消息']")).toBeNull();
  expect(calls).toEqual([]);
});

it("shows the task-stage link only for an unfinished agent stage", async () => {
  const stages = [stage("stg_done", "立项", "delivered", 0), stage("stg_dev", "开发", "pending", 1)];
  const attached: string[] = [];
  await render(<Pipeline stages={stages} runs={[]} currentStageId={null} currentRunId={null} autoRejectCount={0} reuseStageAgent={false} maxRejects={3} onResetRejectCount={async () => undefined} onSavePolicy={async () => undefined} attachStageId="stg_dev" onAttachStage={(item) => attached.push(item.id)} />);
  expect(button("关联游离会话")).toBeUndefined();
  await click("开发");
  await click("关联游离会话");
  expect(attached).toEqual(["stg_dev"]);
});

it("does not put a project task stage picker on the host page", async () => {
  const posts: Array<Record<string, unknown>> = [];
  vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    const url = String(path);
    if (url.endsWith("/attach-session") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return { task: { id: url.split("/")[3] } };
    }
    throw new Error(`unexpected ${url}`);
  });
  localStorage.setItem("folio.interface-language", "zh-CN");
  const free = viewAgent(sampleAgent({ id: "free-1", title: "游离会话", status: "idle", pendingPermissions: [], labels: {} }));
  await render(<LanguageProvider><Agents connections={[host([free])]} tokens={[]} onChange={() => undefined} /></LanguageProvider>);
  expect(button("关联到阶段")).toBeUndefined();
  expect(select("项目")).toBeUndefined();
  expect(posts).toEqual([]);
});

it("translates idle and resumable closed session options", async () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  const free = viewAgent(sampleAgent({ id: "free-1", title: "游离会话", status: "idle" }));
  const closed = viewAgent(sampleAgent({ id: "free-closed", title: "可续关闭", status: "closed", resumable: true }));
  await render(<LanguageProvider><AttachSessionDialog open connections={[host([free, closed])]} onOpenChange={() => undefined} onDone={() => undefined} preset={{ mode: "idle", task: taskFixture(), templates: [templateFixture()], projectDefaultTemplateId: "tpl_1" }} /></LanguageProvider>);
  const option = [...document.querySelectorAll("option")].find((item) => item.textContent?.includes("可续关闭"));
  expect(option?.textContent).toContain("会话已关闭");
  expect([...document.querySelectorAll("option")].some((item) => item.textContent?.includes("空闲"))).toBe(true);
  expect(option?.textContent).not.toContain("closed");
  localStorage.setItem("folio.interface-language", "en");
  await render(<LanguageProvider><AttachSessionDialog open connections={[host([free])]} onOpenChange={() => undefined} onDone={() => undefined} preset={{ mode: "idle", task: taskFixture(), templates: [templateFixture()], projectDefaultTemplateId: "tpl_1" }} /></LanguageProvider>);
  expect([...document.querySelectorAll("option")].some((item) => item.textContent?.includes("Idle"))).toBe(true);
  expect([...document.querySelectorAll("option")].some((item) => /\bidle\b/.test(item.textContent ?? ""))).toBe(false);
});

it("opens the idle attach dialog on the template selected in the workflow bar", async () => {
  localStorage.setItem("folio.interface-language", "en");
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (String(path) === "/api/tasks/tsk_1") return {
      task: { ...taskFixture(), templateId: "tpl_a" },
      acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [],
      comments: [], attachments: [], links: [], currentWorkspace: null, costSummary: null,
    };
    throw new Error(`unexpected ${path}`);
  });
  const templates = [namedTemplate("tpl_a", "任务默认"), namedTemplate("tpl_b", "手选模板", "stg_b")];
  await render(<LanguageProvider><TaskDetail taskId="tsk_1" projects={[projectFixture()]} connections={[]} templates={templates} revision={0} onChanged={() => undefined} onClose={() => undefined} onOpenTask={() => undefined} /></LanguageProvider>);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Start workflow"));
  await choose("Workflow template", "tpl_b");
  await click("Link an unmanaged session to a stage");
  const dialog = document.querySelector(".dialog-content");
  expect(dialog?.textContent).toContain("手选模板");
  expect(dialog?.querySelector("select[aria-label='Workflow template']")).toBeNull();
  expect(dialog?.querySelector("input[type=checkbox]")).toBeNull();
});

it("hides both attach entries while an upstream block is open", async () => {
  localStorage.setItem("folio.interface-language", "en");
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (String(path) === "/api/tasks/tsk_1") return {
      task: { ...taskFixture(), templateId: "tpl_a", workflowState: "idle" },
      acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [],
      comments: [], attachments: [], currentWorkspace: null, costSummary: null,
      links: [{ id: "lnk_1", relation: "blocks", sourceTaskId: "tsk_up", targetTaskId: "tsk_1", satisfied: false }],
    };
    throw new Error(`unexpected ${path}`);
  });
  await render(<LanguageProvider><TaskDetail taskId="tsk_1" projects={[projectFixture()]} connections={[]} templates={[namedTemplate("tpl_a", "Agent first")]} revision={0} onChanged={() => undefined} onClose={() => undefined} onOpenTask={() => undefined} /></LanguageProvider>);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Start workflow"));
  expect(button("Link an unmanaged session to a stage")).toBeUndefined();
});

it("shows the current stage name and submits that stage id", async () => {
  localStorage.setItem("folio.interface-language", "en");
  const posts: Array<Record<string, unknown>> = [];
  vi.spyOn(api, "request").mockImplementation(async (path, init) => {
    if (String(path).endsWith("/attach-session") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return { task: { id: "tsk_1" } };
    }
    throw new Error(`unexpected ${path}`);
  });
  const free = viewAgent(sampleAgent({ id: "free-1", title: "Free", status: "idle" }));
  const template = namedTemplate("tpl_a", "Chosen", "stg_shown");
  template.stages[0]!.name = "Shown stage";
  await render(<LanguageProvider><AttachSessionDialog open connections={[host([free])]} onOpenChange={() => undefined} onDone={() => undefined} preset={{ mode: "idle", task: taskFixture(), templates: [template], projectDefaultTemplateId: null, selectedTemplateId: "tpl_a", worktree: { worktreeEnabled: false, worktreeBase: "feature" } }} /></LanguageProvider>);
  expect(document.querySelector(".dialog-content")?.textContent).toContain("Shown stage");
  await click("Link session");
  expect(posts[0]).toMatchObject({ templateId: "tpl_a", templateStageId: "stg_shown", worktreeEnabled: false, worktreeBase: "feature" });
  await render(<LanguageProvider><AttachSessionDialog open connections={[host([free])]} onOpenChange={() => undefined} onDone={() => undefined} preset={{ mode: "stage", task: taskFixture(), stage: stage("stg_current", "Current stage", "pending", 0), stages: [stage("stg_current", "Current stage", "pending", 0)] }} /></LanguageProvider>);
  expect(document.querySelector(".dialog-content")?.textContent).toContain("Current stage");
  expect(document.querySelector(".dialog-content select[aria-label='Stage']")).toBeNull();
});

it("hides the idle attach entry when the template starts with a gate", async () => {
  localStorage.setItem("folio.interface-language", "en");
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (String(path) === "/api/tasks/tsk_1") return {
      task: { ...taskFixture(), templateId: "tpl_human" },
      acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [],
      comments: [], attachments: [], links: [], currentWorkspace: null, costSummary: null,
    };
    throw new Error(`unexpected ${path}`);
  });
  const humanFirst = namedTemplate("tpl_human", "Human first", "stg_h");
  humanFirst.stages[0]!.kind = "human_only";
  const delayFirst = namedTemplate("tpl_delay", "Delay first", "stg_d");
  delayFirst.stages[0]!.kind = "delay";
  const agentFirst = namedTemplate("tpl_agent", "Agent first", "stg_a");
  await render(<LanguageProvider><TaskDetail taskId="tsk_1" projects={[projectFixture()]} connections={[]} templates={[humanFirst, delayFirst, agentFirst]} revision={0} onChanged={() => undefined} onClose={() => undefined} onOpenTask={() => undefined} /></LanguageProvider>);
  await vi.waitFor(() => expect(document.body.textContent).toContain("Start workflow"));
  expect(button("Link an unmanaged session to a stage")).toBeUndefined();
  await choose("Workflow template", "tpl_delay");
  expect(button("Link an unmanaged session to a stage")).toBeUndefined();
  await choose("Workflow template", "tpl_agent");
  expect(button("Link an unmanaged session to a stage")).toBeTruthy();
});
function viewAgent(agent: ReturnType<typeof sampleAgent>, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return { ...agent, snapshot: "live", execution: agent.status === "running" ? "running" : "idle", label: agent.status, ...extra };
}

function host(agents: AgentViewDto[]): ConnectionDto {
  return {
    id: "con_1", name: "本机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T00:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents, modelCatalog: { providers: [], fetchedAt: "2026-12-07T00:00:00.000Z" },
  };
}

function stage(id: string, name: string, status: TaskStageDto["status"], position: number): TaskStageDto {
  return {
    id, taskId: "tsk_1", sourceStageId: null, position, name, kind: "agent", promptTemplate: "",
    connectionId: null, cwd: null, provider: "codex/gpt", modeId: null, thinkingOptionId: null, modelCandidates: [],
    isolateWorkspace: false, autoAdvance: true, delaySeconds: null, timeoutSeconds: null, timeoutEscalation: null,
    waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, maxConcurrency: null, concurrencyKey: null,
    status, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
  };
}

function taskFixture(): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "任务", description: "", status: "backlog",
    taskTypeId: null,
    taskType: null,
    ownerType: "human", ownerName: "人", ownerAgentKey: null, reviewerName: "", nextAction: "", acceptanceCriteria: "",
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z", templateId: "tpl_1",
    priority: "none", worktreeEnabled: null, worktreeBase: null,
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: null, currentRunId: null, workflowState: "idle", completedAt: null, closedAt: null, closedBy: null,
    closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "",
    autoRejectCount: 0, autoRejectSourceStageId: null,
  };
}

function templateFixture(): WorkflowTemplateDto {
  return {
    id: "tpl_1", name: "流", description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false, version: 0,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    stages: [{
      id: "stg_1", templateId: "tpl_1", position: 0, name: "开发", kind: "agent", promptTemplate: "",
      connectionId: null, cwd: null, provider: "codex/gpt", modeId: null, thinkingOptionId: null, modelCandidates: [],
      isolateWorkspace: false, autoAdvance: true, delaySeconds: null, timeoutSeconds: null, timeoutEscalation: null,
      waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, maxConcurrency: null, concurrencyKey: null,
      createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    }],
  };
}

function namedTemplate(id: string, name: string, stageId = "stg_1"): WorkflowTemplateDto {
  const template = templateFixture();
  return { ...template, id, name, stages: [{ ...template.stages[0]!, id: stageId, templateId: id, name }] };
}

function projectFixture(): ProjectDto {
  return {
    id: "prj_1", name: "Folio", summary: "", defaultTemplateId: "tpl_a", defaultConnectionId: null, defaultCwd: "/repo",
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    maxConcurrency: 0, worktreeEnabled: true, worktreeBase: null, version: 0, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    isDefault: false,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
  };
}

async function render(node: ReactNode) {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
  await act(async () => { root?.render(node); });
}

function text(): string {
  return document.body.textContent ?? "";
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
}

async function click(label: string) {
  const item = button(label);
  expect(item, label).toBeTruthy();
  await act(async () => item!.click());
}

function select(label: string): HTMLSelectElement | undefined {
  return document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`) ?? undefined;
}

async function choose(label: string, value: string) {
  const item = select(label);
  expect(item, label).toBeTruthy();
  await act(async () => {
    item!.value = value;
    item!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
