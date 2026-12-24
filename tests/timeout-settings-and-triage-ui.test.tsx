// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDto } from "@shared/dto/task";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import type { TaskTimeoutTriageDto } from "@shared/stage-timeout";
import { TimeoutSettingsSection } from "../client/src/features/settings/timeout-settings.js";
import { api } from "../client/src/lib/api.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { StageEditor } from "../client/src/views/templates/stage-editor.js";
import { blankStage } from "../client/src/views/templates/draft.js";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

function baseDetail(opts: {
  taskId?: string;
  stageTimeoutSeconds?: number | null;
  runTimeoutSource?: "stage" | "site_default" | null;
  runTimeoutEffectiveSeconds?: number | null;
  escalated?: boolean;
  timeoutTriage?: TaskTimeoutTriageDto | null;
}) {
  const createdAt = "2026-12-25T00:00:00.000Z";
  const taskId = opts.taskId ?? "tsk_src";
  const task: TaskDto = {
    id: taskId,
    projectId: "prj_1",
    projectName: "Folio",
    title: "Timeout Detail",
    description: "",
    status: "in_progress",
    priority: "none",
    completedAt: null,
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt,
    updatedAt: createdAt,
    templateId: "tpl_1",
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1",
    taskId,
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/repo",
    provider: "codex/gpt",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    maxConcurrency: null,
    concurrencyKey: null,
    timeoutSeconds: opts.stageTimeoutSeconds ?? null,
    timeoutEscalation: opts.stageTimeoutSeconds ? "inbox" : null,
    status: "active",
    createdAt,
    updatedAt: createdAt,
  };
  const run: StageRunDto = {
    id: "run_1",
    taskId,
    taskStageId: stage.id,
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "开发",
    provider: "codex/gpt",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/repo",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: createdAt,
    finishedAt: null,
    updatedAt: createdAt,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: "ws_1",
    usage: null,
    timeoutEscalatedAt: opts.escalated === false ? null : "2026-12-25T01:00:00.000Z",
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: opts.escalated === false ? 0 : 1,
    timeoutSource: opts.runTimeoutSource ?? null,
    timeoutEffectiveSeconds: opts.runTimeoutEffectiveSeconds ?? null,
  };
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stage],
    runs: [run],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
    timeoutTriage: opts.timeoutTriage ?? null,
  };
}

describe("AC-6: timeout settings, detail banner links, and template placeholder UI", () => {
  it("loads, validates, saves, and handles 409 conflict in TimeoutSettingsSection", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let stored = { defaultTimeoutSeconds: 3600 as number | null, triageEnabled: true, triagePromptTemplate: "", version: 0, updatedAt: null as string | null };
    const patches: unknown[] = [];
    let forceConflict = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/settings/timeout" && method === "GET") return Response.json(stored);
      if (url === "/api/settings/timeout" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push(body);
        if (forceConflict) {
          forceConflict = false;
          stored = { defaultTimeoutSeconds: 7200, triageEnabled: false, triagePromptTemplate: "Server prompt", version: 2, updatedAt: "2026-12-25T01:00:00.000Z" };
          return Response.json({
            error: {
              code: "conflict",
              message: "超时与排查配置已被其他地方修改，请刷新后重试。",
              translations: { "zh-CN": { message: "超时与排查配置已被其他地方修改，请刷新后重试。" }, en: { message: "The timeout policy was changed elsewhere. Refresh and try again." } },
            },
          }, { status: 409 });
        }
        stored = {
          defaultTimeoutSeconds: body.defaultTimeoutSeconds as number | null,
          triageEnabled: Boolean(body.triageEnabled),
          triagePromptTemplate: String(body.triagePromptTemplate ?? ""),
          version: stored.version + 1,
          updatedAt: "2026-12-25T00:30:00.000Z",
        };
        return Response.json(stored);
      }
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(LanguageProvider, null, createElement(TimeoutSettingsSection, { onExpired: () => undefined })));
    });

    await vi.waitFor(() => {
      const input = host.querySelector<HTMLInputElement>("input[name='defaultTimeoutAmount']");
      expect(input?.disabled).toBe(false);
    });
    expect(host.querySelector<HTMLInputElement>("input[name='defaultTimeoutAmount']")?.value).toBe("60");
    expect(host.querySelector<HTMLSelectElement>("select[name='defaultTimeoutUnit']")?.value).toBe("minutes");
    expect(host.querySelector<HTMLSelectElement>("select[name='triageEnabled']")?.value).toBe("on");
    // Prompt disclosure is collapsed by default
    expect(host.querySelector("details")?.open).toBe(false);

    // Invalid amount shows inline alert and does not submit
    await act(async () => {
      setValue(host.querySelector<HTMLInputElement>("input[name='defaultTimeoutAmount']")!, "10");
      setValue(host.querySelector<HTMLSelectElement>("select[name='defaultTimeoutUnit']")!, "seconds");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
    });
    expect(host.querySelector("[role='alert']")?.textContent).toContain("1 分钟至 30 天");
    expect(patches).toHaveLength(0);

    // Valid save: disable fallback + toggle triage off + custom prompt
    await act(async () => {
      setValue(host.querySelector<HTMLInputElement>("input[name='defaultTimeoutAmount']")!, "");
      setValue(host.querySelector<HTMLSelectElement>("select[name='triageEnabled']")!, "off");
      host.querySelector("summary")!.click();
    });
    await act(async () => {
      setValue(host.querySelector<HTMLTextAreaElement>("textarea[name='triagePromptTemplate']")!, "Investigate only.");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
    });
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      defaultTimeoutSeconds: null,
      triageEnabled: false,
      triagePromptTemplate: "Investigate only.",
      version: 0,
    });

    // 409 conflict reloads latest server values
    forceConflict = true;
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
    });
    await vi.waitFor(() => {
      expect(host.querySelector<HTMLInputElement>("input[name='defaultTimeoutAmount']")?.value).toBe("2");
      expect(host.querySelector<HTMLSelectElement>("select[name='defaultTimeoutUnit']")?.value).toBe("hours");
    });
  });

  it("renders effective site-default timeout label and bidirectional source <-> triage jump buttons in DecisionPanel", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const openedTasks: string[] = [];
    let currentDetail = baseDetail({
      taskId: "tsk_src",
      stageTimeoutSeconds: null,
      runTimeoutSource: "site_default",
      runTimeoutEffectiveSeconds: 3600,
      timeoutTriage: {
        role: "source",
        triageRunId: "trg_1",
        sourceRunId: "run_1",
        escalationCount: 1,
        sourceTimeoutSource: "site_default",
        status: "running",
        skipReason: null,
        triageTaskId: "tsk_trg",
        triageTaskTitle: "超时排查：Timeout Detail",
        createdAt: "2026-12-25T01:00:00.000Z",
        updatedAt: "2026-12-25T01:00:05.000Z",
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/tasks/")) return Response.json(currentDetail);
      return Response.json({});
    }));

    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(TaskDetail, {
        taskId: "tsk_src", projects: [], connections: [], revision: 0,
        onChanged: () => undefined, onClose: () => undefined, onOpenTask: (id) => openedTasks.push(id),
      }));
    });
    await vi.waitFor(() => expect(host.querySelector(".timeout-warning")).not.toBeNull());
    const warning = host.querySelector(".timeout-warning")!;
    expect(warning.textContent).toContain("1h 0m");
    expect(warning.textContent).toContain("全局默认");
    expect(warning.textContent).toContain("自动排查运行中");
    const triageJump = [...warning.querySelectorAll("button.linkish")].find((btn) => btn.textContent?.includes("超时排查：Timeout Detail"));
    expect(triageJump).toBeTruthy();
    await act(async () => (triageJump as HTMLButtonElement).click());
    expect(openedTasks).toEqual(["tsk_trg"]);

    // Now render triage task and verify jump back to source task
    currentDetail = baseDetail({
      taskId: "tsk_trg",
      stageTimeoutSeconds: 900,
      escalated: false,
      timeoutTriage: {
        role: "triage",
        triageRunId: "trg_1",
        sourceTaskId: "tsk_src",
        sourceTaskTitle: "源长时任务",
        sourceStageId: "stg_1",
        sourceStageName: "开发",
        sourceRunId: "run_1",
        escalationCount: 1,
        sourceTimeoutSource: "site_default",
        status: "running",
        createdAt: "2026-12-25T01:00:00.000Z",
        updatedAt: "2026-12-25T01:00:05.000Z",
      },
    });
    await act(async () => {
      root?.render(createElement(TaskDetail, {
        taskId: "tsk_trg", projects: [], connections: [], revision: 1,
        onChanged: () => undefined, onClose: () => undefined, onOpenTask: (id) => openedTasks.push(id),
      }));
    });
    await vi.waitFor(() => expect(host.textContent).toContain("超时排查任务"));
    const sourceJump = [...host.querySelectorAll("button.linkish")].find((btn) => btn.textContent?.includes("源长时任务"));
    expect(sourceJump).toBeTruthy();
    await act(async () => (sourceJump as HTMLButtonElement).click());
    expect(openedTasks).toEqual(["tsk_trg", "tsk_src"]);
  });

  it("shows updated site-default placeholder in template StageEditor without adding controls", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(LanguageProvider, null, createElement(StageEditor, {
        index: 0,
        stage: blankStage("agent"),
        followerName: null,
        connections: [],
        roles: [],
        catalogConnectionId: "",
        catalogFor: () => null,
        catalogError: null,
        catalogBusy: false,
        importing: false,
        canDelete: false,
        onChange: () => undefined,
        onMove: () => undefined,
        onDelete: () => undefined,
        earlier: [],
        onFetch: () => undefined,
        stageCount: 1,
      })));
    });
    const input = host.querySelector<HTMLInputElement>("input[aria-label='超时升级阈值']");
    expect(input?.placeholder).toBe("留空沿用站点全局默认");
  });
});
