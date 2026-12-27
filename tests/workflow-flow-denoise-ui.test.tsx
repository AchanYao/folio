// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityDto, CommentDto } from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { ActivityLogSection } from "../client/src/views/detail/activity-log.js";
import { CommentSelectionBar } from "../client/src/views/detail/comment-selection-bar.js";
import {
  activityTone,
  classifyActivityKind,
  routinePreviewText,
  splitDeliveryBody,
} from "../client/src/views/detail/activity-flow.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderView(node: ReturnType<typeof createElement>, language: "zh-CN" | "en" = "zh-CN") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  host.className = "content";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

function makeStage(overrides: Partial<TaskStageDto> = {}): TaskStageDto {
  const now = "2026-12-19T10:00:00.000Z";
  return {
    id: overrides.id ?? "stg_agent",
    taskId: "tsk_1",
    sourceStageId: null,
    position: overrides.position ?? 0,
    name: overrides.name ?? "开发实现",
    kind: overrides.kind ?? "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/work/folio",
    provider: "anthropic/claude-4",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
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
    allowAgentSubmitSetupProposal: false,
    hostWeight: null,
    resourceClaims: [],
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRun(stageId: string, attempt: number, overrides: Partial<StageRunDto> = {}): StageRunDto {
  const now = "2026-12-19T10:00:00.000Z";
  return {
    id: `run_${stageId}_${attempt}`,
    taskId: "tsk_1",
    taskStageId: stageId,
    attempt,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: `agt_${attempt}`,
    paseoAgentTitle: "开发 Agent",
    provider: "anthropic/claude-4",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/folio",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: now,
    finishedAt: null,
    updatedAt: now,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
    ...overrides,
  };
}

function makeActivity(id: string, kind: string, body: string, minuteOffset: number): ActivityDto {
  return {
    id,
    taskId: "tsk_1",
    kind,
    actorType: "system",
    actorName: "Folio",
    body,
    createdAt: new Date(Date.UTC(2026, 11, 19, 10, minuteOffset)).toISOString(),
  };
}

function makeComment(id: string, seq: number, body: string, minuteOffset: number, overrides: Partial<CommentDto> = {}): CommentDto {
  return {
    id,
    taskId: "tsk_1",
    seq,
    ref: `#C${seq}`,
    stageRunId: null,
    actorType: "human",
    actorName: "Owner",
    body,
    createdAt: new Date(Date.UTC(2026, 11, 19, 10, minuteOffset)).toISOString(),
    kind: "note",
    status: null,
    scope: "task",
    scopeStageId: null,
    summary: body.slice(0, 200),
    items: [],
    parentCommentId: null,
    targetItemId: null,
    resolvedBy: null,
    resolvedAt: null,
    resolvedByCommentId: null,
    supersededByCommentId: null,
    ...overrides,
  };
}

describe("activity-flow classification and helpers", () => {
  it("classifies routine, delivery, and important kinds conservatively", () => {
    for (const kind of [
      "created",
      "updated",
      "stage_entered",
      "stage_waiting_timer",
      "waiting_slot",
      "waiting_dependencies",
      "stage_agent_reused",
      "stage_agent_reuse_skipped",
      "paseo_agent_archived",
      "paseo_workspace_archived",
      "paseo_archive_skipped",
      "paseo_runtime_collected",
      "stage_resumed",
      "model_switch_skipped",
      "spawn_retry",
      "comment_addressed",
      "comment_item_addressed",
      "comment_superseded",
      "comment_updated",
      "evidence_added",
      "share_created",
      "share_revoked",
      "event_ingested",
      "event_synced",
    ]) {
      expect(classifyActivityKind(kind), kind).toBe("routine");
    }

    expect(classifyActivityKind("stage_delivered")).toBe("delivery");

    for (const kind of [
      "stage_rejected",
      "execution_error",
      "accepted",
      "task_closed",
      "workflow_customized",
      "delivered",
      "dispatch",
      "submit",
      "brand_new_unknown_kind",
    ]) {
      expect(classifyActivityKind(kind), kind).toBe("important");
    }
  });

  it("maps semantic danger and warning tones strictly", () => {
    for (const kind of [
      "stage_rejected",
      "rejected",
      "execution_error",
      "stage_failed",
      "permission",
      "human_blocked",
      "paseo_unreachable",
      "auto_reject_limited",
      "spawn_unreconciled",
      "orphan_agent",
      "outage_delivery_blocked",
      "outage_delivery_resume_failed",
      "runtime_interrupted",
      "runtime_interrupted_resume_failed",
      "plain_workspace_unavailable",
      "model_switch_failed",
    ]) {
      expect(activityTone(kind), kind).toBe("danger");
    }

    for (const kind of [
      "awaiting_delivery",
      "awaiting_review",
      "stage_timeout",
      "stage_timeout_escalated",
    ]) {
      expect(activityTone(kind), kind).toBe("warning");
    }

    expect(activityTone("stage_delivered")).toBeNull();
    expect(activityTone("accepted")).toBeNull();
    expect(activityTone("stage_entered")).toBeNull();
    expect(activityTone("unknown_future_kind")).toBeNull();
  });

  it("splits stage delivery bodies into inline headline vs collapsible summary", () => {
    expect(splitDeliveryBody("开发实现 已交付。")).toEqual({ headline: "开发实现 已交付。", summary: null });
    expect(splitDeliveryBody("开发实现 已交付。 已完成全部改动。")).toEqual({
      headline: "开发实现 已交付。 已完成全部改动。",
      summary: null,
    });

    const longSummary = "甲".repeat(61);
    expect(splitDeliveryBody(`开发实现 已交付。 ${longSummary}`)).toEqual({
      headline: "开发实现 已交付。",
      summary: longSummary,
    });

    expect(splitDeliveryBody("开发实现 已交付。\n第一行\n第二行")).toEqual({
      headline: "开发实现 已交付。",
      summary: "第一行\n第二行",
    });

    expect(splitDeliveryBody("无句号标题\n补充说明")).toEqual({
      headline: "无句号标题",
      summary: "补充说明",
    });
  });

  it("builds a concise deduplicated preview for folded routine logs", () => {
    const preview = routinePreviewText([
      "进入开发实现（第 1 次）。",
      "进入开发实现（第 1 次）。",
      "等待并发槽位。",
      "已归档旧 Agent。",
      "第四条不应出现。",
    ]);
    expect(preview).toBe("进入开发实现（第 1 次） · 等待并发槽位 · 已归档旧 Agent");
  });
});

describe("Pipeline denoising", () => {
  it("hides zero send-back threshold, reuse hint, and empty run history; collapses stage configuration", async () => {
    const agentStage = makeStage({
      id: "stg_agent",
      position: 0,
      name: "开发实现",
      kind: "agent",
      modelCandidates: [
        { provider: "anthropic/claude-4", modeId: "code", thinkingOptionId: "high" },
        { provider: "openai/gpt-5", modeId: null, thinkingOptionId: null },
      ],
      allowAgentEditTask: true,
      allowAgentSpawnTasks: true,
      hostWeight: 2,
      resourceClaims: [{ poolId: "rpl_ui", cost: 1 }],
    });
    const humanStage = makeStage({ id: "stg_human", position: 1, name: "人工验收", kind: "human_only" });
    const delayStage = makeStage({ id: "stg_delay", position: 2, name: "观察等待", kind: "delay" });
    const run = makeRun(agentStage.id, 1);

    await renderView(createElement(Pipeline, {
      stages: [agentStage, humanStage, delayStage],
      runs: [run],
      currentStageId: agentStage.id,
      currentRunId: run.id,
      autoRejectCount: 0,
      reuseStageAgent: true,
      maxRejects: 3,
      onResetRejectCount: async () => {},
      onSavePolicy: async () => {},
    }));

    const top = document.querySelector(".console-top")!;
    expect(top.textContent).not.toContain("打回次数");
    expect(top.textContent).not.toContain("优先复用同阶段 Agent");
    expect(top.textContent).not.toContain("重置打回次数");

    expect(document.body.textContent).not.toContain("暂无历史尝试");
    expect(document.body.textContent).not.toContain("历史运行");

    const config = document.querySelector<HTMLDetailsElement>(".stage-config-disclosure")!;
    expect(config).not.toBeNull();
    expect(config.open).toBe(false);
    const summaryText = config.querySelector("summary")?.textContent ?? "";
    expect(summaryText).toContain("阶段配置");
    expect(summaryText).toContain("anthropic/claude-4 · code · high (+1)");
    expect(summaryText).toContain("可改正文");
    expect(summaryText).toContain("可建子任务");
    expect(summaryText).toContain("本机 2 点");
    expect(summaryText).toContain("1 个池");

    await act(async () => { config.querySelector("summary")!.click(); });
    expect(config.open).toBe(true);
    expect(config.textContent).toContain("阶段策略");
    expect(config.textContent).toContain("配置的模型");
    expect(config.textContent).toContain("openai/gpt-5");

    // Non-agent stages do not show stage configuration.
    const humanBtn = [...document.querySelectorAll<HTMLButtonElement>(".console-index button")].find((b) => b.textContent?.includes("人工验收"))!;
    await act(async () => { humanBtn.click(); });
    expect(document.querySelector(".stage-config-disclosure")).toBeNull();

    const delayBtn = [...document.querySelectorAll<HTMLButtonElement>(".console-index button")].find((b) => b.textContent?.includes("观察等待"))!;
    await act(async () => { delayBtn.click(); });
    expect(document.querySelector(".stage-config-disclosure")).toBeNull();

    // Switching back to the agent stage starts collapsed again (key={open.id}).
    const agentBtn = [...document.querySelectorAll<HTMLButtonElement>(".console-index button")].find((b) => b.textContent?.includes("开发实现"))!;
    await act(async () => { agentBtn.click(); });
    expect(document.querySelector<HTMLDetailsElement>(".stage-config-disclosure")!.open).toBe(false);
  });

  it("shows send-back count/reset when >0, shows run history when present, and falls back in English", async () => {
    const stage = makeStage({ id: "stg_1", modelCandidates: [] });
    const run1 = makeRun(stage.id, 1, { status: "error", finishedAt: "2026-12-19T10:05:00.000Z" });
    const run2 = makeRun(stage.id, 2, { status: "running" });
    const onReset = vi.fn(async () => {});

    await renderView(createElement(Pipeline, {
      stages: [stage],
      runs: [run1, run2],
      currentStageId: stage.id,
      currentRunId: run2.id,
      autoRejectCount: 3,
      reuseStageAgent: true,
      maxRejects: 3,
      onResetRejectCount: onReset,
      onSavePolicy: async () => {},
    }), "en");

    const top = document.querySelector(".console-top")!;
    expect(top.textContent).toContain("Send-backs used: 3 (guidance threshold 3 / hard limit 6)");
    expect(top.textContent).toContain("New Agent stages will receive guidance");
    expect(top.textContent).not.toContain("Prefer reusing the stage Agent");

    const resetBtn = [...top.querySelectorAll("button")].find((b) => b.textContent === "Reset send-back count")!;
    await act(async () => { resetBtn.click(); });
    expect(onReset).toHaveBeenCalledTimes(1);

    expect(document.body.textContent).toContain("Run history");
    expect(document.body.textContent).toContain("1 attempt");

    const config = document.querySelector<HTMLDetailsElement>(".stage-config-disclosure")!;
    expect(config.open).toBe(false);
    expect(config.querySelector("summary")?.textContent).toContain("Stage configuration");
    expect(config.querySelector("summary")?.textContent).toContain("Default policy · No model");
  });
});

describe("ActivityLogSection flow denoising and pure ActivityPanel", () => {
  it("folds consecutive routine logs, compacts long deliveries, and highlights danger/warning tones inside ActivityLogSection", async () => {
    const longDeliveryBody = `开发实现 已交付。\n${"详细交付说明内容".repeat(12)}`;
    const activity: ActivityDto[] = [
      makeActivity("a1", "created", "创建了任务。", 1),
      makeActivity("a2", "stage_entered", "进入开发实现（第 1 次）。", 2),
      makeActivity("a3", "waiting_slot", "等待并发槽位。", 3),
      makeActivity("a4", "stage_delivered", "立项定稿 已交付。 方案已确认。", 4),
      makeActivity("a5", "stage_delivered", longDeliveryBody, 5),
      makeActivity("a6", "stage_rejected", "打回到开发实现：缺少单测。", 6),
      makeActivity("a7", "awaiting_delivery", "Agent 已停下尚未交付。", 7),
      makeActivity("a8", "future_unknown_event", "未知事件依然直出。", 8),
      makeActivity("a9", "paseo_agent_archived", "已归档 Agent。", 9),
    ];

    await renderView(createElement(ActivityLogSection, { activity }), "zh-CN");

    const outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    expect(outer.open).toBe(false);
    expect(outer.querySelector(".ui-disclosure-meta")?.textContent).toBe("9 条 · 含 2 条异常/提醒");
    await act(async () => { outer.querySelector("summary")!.click(); });
    expect(outer.open).toBe(true);

    const folds = [...document.querySelectorAll<HTMLDetailsElement>(".activity-flow-fold")];
    expect(folds).toHaveLength(2);
    expect(folds[0]!.open).toBe(false);
    expect(folds[0]!.querySelector("summary")?.textContent).toContain("过程记录 · 3 条");
    expect(folds[0]!.querySelector("summary")?.textContent).toContain("创建了任务");
    expect(folds[1]!.querySelector("summary")?.textContent).toContain("过程记录 · 1 条");

    // Expand first fold to verify raw original entries stay intact in order.
    await act(async () => { folds[0]!.querySelector("summary")!.click(); });
    expect(folds[0]!.open).toBe(true);
    const inner = [...folds[0]!.querySelectorAll(".activity-flow")];
    expect(inner.map((el) => el.textContent)).toEqual([
      expect.stringContaining("创建了任务。"),
      expect.stringContaining("进入开发实现（第 1 次）。"),
      expect.stringContaining("等待并发槽位。"),
    ]);

    // Short delivery renders inline without Disclosure.
    const topFlows = [...document.querySelectorAll<HTMLElement>(".activity-log-list > .activity-flow")];
    expect(topFlows).toHaveLength(5);
    expect(topFlows[0]!.textContent).toContain("立项定稿 已交付。 方案已确认。");
    expect(topFlows[0]!.querySelector(".activity-flow-delivery")).toBeNull();

    // Long delivery shows single-line headline + collapsed Disclosure containing full original body.
    expect(topFlows[1]!.querySelector(".activity-flow-headline")?.textContent).toBe("开发实现 已交付。");
    const deliveryDisclosure = topFlows[1]!.querySelector<HTMLDetailsElement>(".activity-flow-delivery")!;
    expect(deliveryDisclosure.open).toBe(false);
    expect(deliveryDisclosure.querySelector("summary")?.textContent).toContain("查看交付摘要");
    await act(async () => { deliveryDisclosure.querySelector("summary")!.click(); });
    expect(deliveryDisclosure.open).toBe(true);
    expect(deliveryDisclosure.textContent).toContain("详细交付说明内容");

    // Semantic tones and unknown event visibility.
    expect(topFlows[2]!.dataset.tone).toBe("danger");
    expect(topFlows[2]!.textContent).toContain("打回到开发实现");
    expect(topFlows[3]!.dataset.tone).toBe("warning");
    expect(topFlows[3]!.textContent).toContain("Agent 已停下尚未交付");
    expect(topFlows[4]!.dataset.tone).toBeUndefined();
    expect(topFlows[4]!.textContent).toContain("未知事件依然直出");
    expect(outer.querySelector("button")).toBeNull();
  });

  it("keeps ActivityPanel pure comments and locates open items across comment pagination", async () => {
    const comments: CommentDto[] = [
      makeComment("cmt_old", 1, "很早的未闭环问题", 0, { kind: "question", status: "open" }),
      ...Array.from({ length: 24 }, (_, index) =>
        makeComment(`cmt_mid_${index}`, index + 2, `中间评论 #${index + 1}`, index + 1),
      ),
      makeComment("cmt_recent", 26, "最近一条评论", 35),
    ];

    await renderView(createElement(ActivityPanel, {
      taskId: "tsk_1",
      comments,
      onChanged: () => {},
    }), "zh-CN");

    expect(document.querySelector(".seg")).toBeNull();
    expect(document.querySelector(".activity-flow")).toBeNull();
    expect(document.querySelector(".activity-flow-fold")).toBeNull();
    expect(document.querySelector('[data-comment-id="cmt_old"]')).toBeNull();
    expect(document.querySelector('[data-comment-id="cmt_recent"]')).not.toBeNull();

    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const queueSummary = document.querySelector<HTMLElement>(".activity-open-queue > summary")!;
    await act(async () => { queueSummary.click(); });
    const jumpBtn = document.querySelector<HTMLButtonElement>(".open-queue-item")!;
    await act(async () => { jumpBtn.click(); });
    expect(scrollSpy).toHaveBeenCalled();
    expect(document.querySelector('[data-comment-id="cmt_old"]')?.getAttribute("data-highlight")).toBe("true");
  });

  it("never shows the selection follow-up bar for selections inside ActivityLogSection", async () => {
    const activity: ActivityDto[] = [
      makeActivity("a1", "stage_entered", "进入开发实现阶段。", 1),
      makeActivity("a2", "stage_rejected", "打回原因说明。", 2),
    ];

    await renderView(createElement("div", null,
      createElement(ActivityLogSection, { activity }),
      createElement(CommentSelectionBar, { enabled: true, resetKey: "tsk_1", onFollow: () => {} }),
    ), "en");
    const outer = document.querySelector<HTMLDetailsElement>(".activity-log")!;
    await act(async () => { outer.querySelector("summary")!.click(); });

    expect(document.querySelector(".activity-flow-fold summary")?.textContent).toContain("Process log · 1");

    const flowText = document.querySelector(".activity-flow .activity-markdown")?.firstChild;
    expect(flowText).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(flowText!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.querySelector(".comment-selection-bar")).toBeNull();
  });
});
