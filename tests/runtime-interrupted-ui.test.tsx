// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { inboxNext } from "../client/src/lib/inbox-copy.js";
import { inboxBadge } from "../client/src/lib/labels.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { translate } from "../client/src/lib/messages.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { AcceptanceAction, TaskDto } from "../shared/dto/task.js";
import type { ActivityDto } from "../shared/dto/collaboration.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { RuntimeInterruptedInfo, StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

let view: Root | null = null;
const request = api.request.bind(api);

afterEach(() => {
  api.request = request;
  api.language = "zh-CN";
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

type Stop = {
  kind: string;
  text: string | null;
  message: string | null;
  collected: boolean;
  interruption?: RuntimeInterruptedInfo | null;
};

const interrupted = (patch: Partial<RuntimeInterruptedInfo>): RuntimeInterruptedInfo => ({
  cause: "unsafe_tool",
  toolName: "bash",
  detail: "bash: git push origin main",
  attempts: 0,
  maxAttempts: 2,
  at: "2026-12-17T07:15:23.892Z",
  ...patch,
});

describe("runtime interrupted presentation", () => {
  it("labels the stop block and tool detail in both languages without adding controls", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.stageStopReason = {
      kind: "runtime_interrupted",
      text: "运行中回合被宿主机重启或进程回收打断，未自动续跑：中断点涉及写入、外部副作用或未列入只读/本地校验白名单的操作（bash: git push origin main）。",
      message: null,
      collected: true,
      interruption: interrupted({}),
    };
    await render(body);
    const block = () => document.querySelector<HTMLElement>(".stop-reason")!;
    expect(block().dataset.kind).toBe("runtime_interrupted");
    expect(block().querySelector("[data-stop-label]")?.textContent).toBe("重启中断");
    expect(block().textContent).toContain("运行中回合被宿主机重启或进程回收打断");
    expect(block().textContent).toContain("未列入安全白名单");
    expect(block().querySelector(".raw-diagnostic pre")?.textContent).toBe("bash: git push origin main");
    const buttonsBefore = document.querySelectorAll(".decision-panel button").length;
    await choose("en");
    expect(block().querySelector("[data-stop-label]")?.textContent).toBe("Interrupted by restart");
    expect(block().textContent).toContain("host restart or process collection");
    expect(block().textContent).toContain("outside the read-only allowlist");
    expect(block().textContent).not.toMatch(/\p{Script=Han}/u);
    expect(document.querySelectorAll(".decision-panel button").length).toBe(buttonsBefore);
  });

  it.each([
    ["resume_limit", interrupted({ cause: "resume_limit", detail: null, attempts: 2, maxAttempts: 2 }),
      "自动续跑已达上限（2/2）", "Automatic resume reached its limit (2/2)", false],
    ["resume_unconfirmed", interrupted({ cause: "resume_unconfirmed", detail: null, attempts: 1 }),
      "同一中断快照的自动续跑结果未确认", "not confirmed", false],
    ["resume_failed", interrupted({ cause: "resume_failed", detail: "send failed" }),
      "自动续跑指令发送失败", "failed to send", true],
    ["unverified_timeline", interrupted({ cause: "unverified_timeline", detail: "gap" }),
      "无法核实最后回合是否已正常收尾", "could not be verified", false],
    ["blocked_state", interrupted({ cause: "blocked_state", detail: "human_blocked" }),
      "任务处于人工受阻", "manually blocked", false],
  ] as const)("renders %s clearly in both languages", async (_cause, interruption, zh, en, showsDetail) => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.stageStopReason = { kind: "runtime_interrupted", text: "detail", message: null, collected: true, interruption };
    await render(body);
    const block = document.querySelector<HTMLElement>(".stop-reason")!;
    expect(block.dataset.kind).toBe("runtime_interrupted");
    expect(block.textContent).toContain(zh);
    expect(block.querySelectorAll(".raw-diagnostic pre").length).toBe(showsDetail ? 1 : 0);
    await choose("en");
    expect(block.textContent).toContain(en);
    expect(block.querySelectorAll(".raw-diagnostic pre").length).toBe(showsDetail ? 1 : 0);
    if (!showsDetail) expect(block.textContent).not.toContain("gap");
    expect(block.textContent).not.toMatch(/gap|human_blocked|resume_limit|unverified_timeline/);
  });

  it("falls back to the stored interruption text when no structured cause is present", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.stageStopReason = { kind: "runtime_interrupted", text: "旧记录的中断说明", message: null, collected: true };
    await render(body);
    const block = document.querySelector<HTMLElement>(".stop-reason")!;
    expect(block.textContent).toContain("旧记录的中断说明");
    expect(block.querySelector(".raw-diagnostic pre")?.textContent).toBe("旧记录的中断说明");
  });

  it("uses the interrupted badge and next-step copy", () => {
    expect(inboxBadge({ reason: "runtime_interrupted", stageKind: "agent" })).toBe("重启中断");
    expect(inboxBadge({ reason: "runtime_interrupted", stageKind: "agent" }, "en")).toBe("Interrupted");
    expect(inboxNext.runtime_interrupted).toBe("runtimeInterruptedNext");
    expect(translate("zh-CN", "runtimeInterruptedNext")).toContain("核查中断原因");
    expect(translate("en", "runtimeInterruptedNext")).toContain("Check why it stopped");
  });
});

async function render(body: ReturnType<typeof payload>): Promise<void> {
  api.request = (async () => body) as typeof api.request;
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    }));
  });
}

async function choose(language: "zh-CN" | "en"): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>(".language-select")!;
  await act(async () => {
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function props() {
  return {
    taskId: "tsk_1",
    projects: [],
    connections: [] as ConnectionDto[],
    revision: 0,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function payload(): {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  artifacts: [];
  activity: ActivityDto[];
  associations: [];
  dispatches: [];
  stages: TaskStageDto[];
  runs: StageRunDto[];
  comments: [];
  attachments: [];
  links: [];
  currentWorkspace: null;
  stageStopReason: Stop | null;
} {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "重启打断", description: "", status: "in_progress", priority: "none",
    completedAt: null, taskTypeId: null, taskType: null, ownerType: "human", ownerName: "负责人", ownerAgentKey: null, reviewerName: "", nextAction: "",
    acceptanceCriteria: "", createdAt, updatedAt: createdAt, templateId: "tpl_1", currentStageId: "stg_1", currentRunId: "run_1",
    workflowState: "awaiting_delivery", closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1", taskId: task.id, sourceStageId: null, position: 0, name: "开发", kind: "agent", promptTemplate: "",
    connectionId: "con_1", cwd: "/work/app", provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: false, delaySeconds: null, timeoutSeconds: null,
    timeoutEscalation: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, status: "active", createdAt, updatedAt: createdAt,
    maxConcurrency: null, concurrencyKey: null,
  };
  const run: StageRunDto = {
    id: "run_1", taskId: task.id, taskStageId: stage.id, attempt: 1, kind: "agent", status: "awaiting_delivery",
    connectionId: "con_1", paseoAgentId: "agt_1", paseoAgentTitle: "开发", provider: "omp/viate/grok-4.7", candidateIndex: 0,
    fallbackHistory: [], cwd: "/work/app", wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage: null, error: null,
    startedAt: createdAt, finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
  return {
    task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [stage], runs: [run],
    comments: [], attachments: [], links: [], currentWorkspace: null, stageStopReason: null,
  };
}
