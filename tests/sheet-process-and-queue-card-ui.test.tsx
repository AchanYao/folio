// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { ChatEntry } from "../shared/dto/stage-chat.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Overview } from "../client/src/views/overview.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { buildSheetFeed } from "../client/src/views/detail/sheet/sheet-feed.js";
import type { SheetChatItem, SheetStageFold, SheetTimelineController } from "../client/src/views/detail/sheet/sheet-types.js";
import type { SheetRun } from "../client/src/views/detail/sheet/stage-chat-types.js";
import { formatProviderModelLabel, formatSheetAgentTitle, parseProcessStepText } from "../client/src/views/detail/sheet/sheet-format.js";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeInboxItem(over: Partial<InboxItemDto> & { taskId: string; title: string }): InboxItemDto {
  return {
    projectName: "Folio",
    status: "awaiting_review",
    priority: "high",
    reason: "awaiting_delivery",
    detail: "代理已经停下，但没有调用交付。",
    updatedAt: "2026-12-31T00:07:00.000Z",
    stageKind: "agent",
    stageName: "执行",
    workflowState: "awaiting_delivery",
    waitingSince: "2026-12-30T09:00:00.000Z",
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { count: 0, softLimit: 3, hardLimit: 6, parked: false, level: "none" },
    waitingActor: { kind: "human_stage", label: null },
    ...over,
  };
}

function entry(seq: number, kind: ChatEntry["kind"], text: string, extra: Partial<ChatEntry> = {}): ChatEntry {
  return {
    seq,
    startSeq: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    turnId: "turn_1",
    kind,
    text,
    timestamp: `2026-12-31T00:07:${String(seq).padStart(2, "0")}.000Z`,
    ...extra,
  };
}

function chatItem(seq: number, kind: ChatEntry["kind"], text: string, over: Partial<SheetChatItem> = {}, entryOver: Partial<ChatEntry> = {}): SheetChatItem {
  return {
    key: `chat:run_a:${seq}`,
    entry: entry(seq, kind, text, entryOver),
    role: "active",
    targetRunId: "run_a",
    windowRunId: "run_a",
    unprovenReason: null,
    ...over,
  };
}

function makeController(over: Partial<SheetTimelineController> = {}): SheetTimelineController {
  return {
    interactive: true,
    chatRoute: true,
    streamStatus: "live",
    streamUnavailableReason: null,
    activeRunId: "run_a",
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
    taskStageId: "stg_a",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoEndpointGeneration: 4,
    spawnNonce: "nonce",
    startedAt: "2026-12-31T00:06:00.000Z",
    paseoAgentTitle: "[Yp5VEgTrRO5a] 执行 - 在明天 fix 中新增加签处理改动",
    provider: 'dsh/["viate","deepseek-v4.1-flash"]',
    ...over,
  };
}

async function mount(node: React.ReactNode) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<LanguageProvider>{node}</LanguageProvider>));
  return host;
}

describe("queue card without redundant solid action button", () => {
  it("keeps the entire card clickable with no solid review button for warning or permission items", async () => {
    const onSelect = vi.fn();
    const items = [
      makeInboxItem({ taskId: "tsk_warn", title: "在明天 fix 中新增加签处理改动" }),
      makeInboxItem({ taskId: "tsk_perm", title: "权限等待任务", reason: "permission", detail: "等待处理权限" }),
    ];
    const view = await mount(
      <Overview
        projects={[]}
        templates={[]}
        inbox={items}
        connections={[]}
        onOpenTask={vi.fn()}
        onOpenProject={vi.fn()}
        onOpenScheduling={vi.fn()}
        onNewProject={vi.fn()}
        onChanged={vi.fn()}
        inboxView={{
          entries: items.map((item) => ({ item, handled: false, departed: false })),
          pendingCount: 0,
          selectedId: "tsk_warn",
          onSelect,
          onSort: vi.fn(),
          onRefresh: vi.fn(),
        }}
      />,
    );
    expect(view.querySelector(".attention-actions")).toBeNull();
    expect(view.textContent).not.toContain("进入纸面拍板");
    expect(view.textContent).not.toContain("查看 Paseo 入口");
    const cards = [...view.querySelectorAll<HTMLElement>(".attention-card")];
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute("data-active")).toBe("true");
    expect(cards[1]?.getAttribute("data-active")).toBeNull();
    const permBtn = cards[1]!.querySelector<HTMLButtonElement>("button.row-link")!;
    await act(async () => permBtn.click());
    expect(onSelect).toHaveBeenCalledWith("tsk_perm");
  });

  it("removes two-column button reservation and hides hover chevron in split pane", () => {
    const shell = readFileSync("client/src/styles/shell.css", "utf8");
    const cardRule = shell.match(/\.attention-card\s*\{[^}]*\}/)?.[0] ?? "";
    expect(cardRule).not.toContain("minmax(0, 1fr) auto");
    expect(shell).toMatch(/\.inbox-workspace\[data-open="true"\]\[data-wide="true"\]\s+\.attention-chevron\s*\{[^}]*display:\s*none/);
  });
});

describe("sheet format helpers", () => {
  it("formats JSON-array provider labels cleanly without raw brackets or quotes", () => {
    expect(formatProviderModelLabel('dsh/["viate","deepseek-v4.1-flash"]')).toBe("dsh · viate/deepseek-v4.1-flash");
    expect(formatProviderModelLabel('["viate","deepseek-v4.1-flash"]')).toBe("viate/deepseek-v4.1-flash");
    expect(formatProviderModelLabel("omp/viate/grok")).toBe("omp/viate/grok");
    expect(formatProviderModelLabel("  ")).toBeNull();
    expect(formatProviderModelLabel(null)).toBeNull();
    expect(formatProviderModelLabel('dsh/["broken')).toBe('dsh/["broken');
  });

  it("strips redundant task id and title from Folio-spawned agent headers", () => {
    expect(formatSheetAgentTitle("[Yp5VEgTrRO5a] 执行 - 在明天 fix 中新增加签处理改动", "执行", "代理")).toBe("执行");
    expect(formatSheetAgentTitle("[abc123] 开发-自测 - 在明天 fix 中", "开发-自测", "代理")).toBe("开发-自测");
    expect(formatSheetAgentTitle("Builder", "Build", "代理")).toBe("Builder");
    expect(formatSheetAgentTitle("", "Build", "代理")).toBe("Build");
    expect(formatSheetAgentTitle(null, null, "代理")).toBe("代理");
  });

  it("splits tool names from single-line summaries", () => {
    expect(parseProcessStepText("pwsh: $env:FOLIO_TASK_ID;\nGet-Command folio")).toEqual({
      tool: "pwsh",
      summary: "$env:FOLIO_TASK_ID; Get-Command folio",
    });
    expect(parseProcessStepText("skill")).toEqual({
      tool: "skill",
      summary: "",
    });
    expect(parseProcessStepText("https://example.com/path")).toEqual({
      tool: null,
      summary: "https://example.com/path",
    });
  });
});

describe("unified timeline process aggregation and header deduplication", () => {
  it("collapses reasoning, tool steps, and sandwiched interim narration into one expandable strip and cleans agent headers", async () => {
    const activeItems = [
      chatItem(1, "user", "Task ID: tsk_Yp5VEgTrRO5a"),
      chatItem(2, "reasoning", "The user says: First read this task's compact stage context."),
      chatItem(3, "assistant", "I'll start by loading the Folio skill."),
      chatItem(4, "tool", "skill"),
      chatItem(5, "reasoning", "Now call get_task_context with mode stage."),
      chatItem(6, "assistant", "Now let me read this task's stage context from Folio."),
      chatItem(7, "tool", "pwsh: $env:FOLIO_TASK_ID; Get-Command folio"),
      chatItem(8, "tool", "pwsh: Get-Content comments.json\nsecond detail line"),
      chatItem(9, "reasoning", "I have the stage context. Ready to summarize."),
      chatItem(10, "assistant", "最终结论：已完成阶段检查并确认范围。", {}, { turnId: "turn_1" }),
      chatItem(11, "assistant", "补充说明：无额外阻断项。", {}, { turnId: "turn_1" }),
    ];

    const blocks = buildSheetFeed([], { activeItems, localItems: [] });
    expect(blocks.map((block) => block.kind)).toEqual(["chat", "processGroup", "chat", "chat"]);

    const view = await mount(
      <ActivityPanel
        taskId="tsk_Yp5VEgTrRO5a"
        comments={[]}
        stages={[{ id: "stg_a", kind: "agent", name: "执行", position: 0, status: "active" }]}
        runs={[makeRun({ id: "run_a" })]}
        currentStageId="stg_a"
        onChanged={vi.fn()}
        unified={makeController({ activeItems })}
      />,
    );

    expect(view.querySelectorAll(".sheet-chat-step")).toHaveLength(0);
    const groups = view.querySelectorAll(".sheet-process-group");
    expect(groups).toHaveLength(1);
    const toggle = groups[0]!.querySelector<HTMLButtonElement>(".sheet-process-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("执行过程");
    expect(toggle.textContent).toContain("3 次工具调用");
    expect(toggle.textContent).toContain("3 段推理");
    expect(view.querySelector(".sheet-process-list")).toBeNull();

    // Final substantive conclusion stays visible and consecutive agent message omits repeated header.
    const agentRows = [...view.querySelectorAll(".sheet-chat-agent")];
    expect(agentRows).toHaveLength(2);
    expect(agentRows[0]!.textContent).toContain("最终结论：已完成阶段检查并确认范围。");
    expect(agentRows[0]!.querySelector(".tl-head")?.textContent).toContain("执行");
    expect(agentRows[0]!.querySelector(".tl-head")?.textContent).toContain("dsh · viate/deepseek-v4.1-flash");
    expect(agentRows[0]!.textContent).not.toContain('dsh/["viate","deepseek-v4.1-flash"]');
    expect(agentRows[0]!.textContent).not.toContain("[Yp5VEgTrRO5a]");
    expect(agentRows[1]!.querySelector(".tl-head")).toBeNull();
    expect(agentRows[1]!.getAttribute("data-continued")).toBe("true");
    expect(agentRows[1]!.textContent).toContain("补充说明：无额外阻断项。");

    // Expand group -> compact list with per-step detail expansion.
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const steps = [...view.querySelectorAll<HTMLButtonElement>(".sheet-process-step-btn")];
    expect(steps).toHaveLength(8);
    expect(steps[6]!.textContent).toContain("pwsh");
    expect(view.querySelector(".sheet-process-step-detail")).toBeNull();
    await act(async () => steps[6]!.click());
    expect(view.querySelector(".sheet-process-step-detail")?.textContent).toContain("second detail line");
  });

  it("never merges entries across different attribution roles or target runs", () => {
    const blocks = buildSheetFeed([], {
      activeItems: [
        chatItem(1, "tool", "pwsh: active step", { role: "active", targetRunId: "run_a" }),
        chatItem(2, "tool", "pwsh: late step", { role: "late", targetRunId: "run_old" }),
        chatItem(3, "reasoning", "unproven thought", { role: "unproven", targetRunId: null, unprovenReason: "anchor-missing" }),
      ],
      localItems: [],
    });
    expect(blocks.map((block) => block.kind)).toEqual(["processGroup", "processGroup", "processGroup"]);
  });

  it("does not swallow a multi-paragraph substantive assistant message into a process group", () => {
    const blocks = buildSheetFeed([], {
      activeItems: [
        chatItem(1, "reasoning", "plan"),
        chatItem(2, "assistant", "第一段结论。\n\n第二段详细说明。", {}, { turnId: "turn_1" }),
        chatItem(3, "tool", "pwsh: next", {}, { turnId: "turn_2" }),
      ],
      localItems: [],
    });
    expect(blocks.map((block) => block.kind)).toEqual(["processGroup", "chat", "processGroup"]);
  });

  it("folds a leading short interim assistant note when the next step in the same turn is a tool call", () => {
    const blocks = buildSheetFeed([], {
      activeItems: [
        chatItem(1, "assistant", "Let me inspect the files first.", {}, { turnId: "turn_x" }),
        chatItem(2, "tool", "read: package.json", {}, { turnId: "turn_x" }),
        chatItem(3, "assistant", "Done checking package.json.", {}, { turnId: "turn_x" }),
      ],
      localItems: [],
    });
    expect(blocks.map((block) => block.kind)).toEqual(["processGroup", "chat"]);
  });

  it("collapses process steps inside expanded delivered stage folds too", async () => {
    const fold: SheetStageFold = {
      stageId: "stg_old",
      runId: "run_old",
      name: "调研",
      position: 0,
      status: "delivered",
      summary: "已完成",
      time: "2026-12-31T00:05:00.000Z",
      entries: [
        { key: "f1", entry: entry(1, "reasoning", "Check files first"), proof: { kind: "run", runId: "run_old", proof: "native-window" } },
        { key: "f2", entry: entry(2, "tool", "read: README.md"), proof: { kind: "run", runId: "run_old", proof: "native-window" } },
        { key: "f3", entry: entry(3, "assistant", "调研结论一"), proof: { kind: "run", runId: "run_old", proof: "native-window" } },
        { key: "f4", entry: entry(4, "assistant", "调研结论二"), proof: { kind: "run", runId: "run_old", proof: "native-window" } },
      ],
      unproven: [],
      hasBinding: true,
      loading: false,
      loaded: true,
      unavailableReason: null,
      needsEarlier: false,
      hasOlder: false,
      loadingEarlier: false,
      expanded: true,
      sameSession: false,
      onExpand: vi.fn(),
      onLoadEarlier: vi.fn(),
    };
    const view = await mount(
      <ActivityPanel
        taskId="tsk_1"
        comments={[]}
        stages={[{ id: "stg_old", kind: "agent", name: "调研", position: 0, status: "delivered" }]}
        runs={[makeRun({ id: "run_old", taskStageId: "stg_old" })]}
        currentStageId={null}
        onChanged={vi.fn()}
        unified={makeController({ activeRunId: null, folds: [fold] })}
      />,
    );
    expect(view.querySelectorAll(".sheet-fold-body .sheet-process-group")).toHaveLength(1);
    expect(view.querySelectorAll(".sheet-fold-body .sheet-chat-step")).toHaveLength(0);
    const foldAgents = [...view.querySelectorAll(".sheet-fold-body .sheet-chat-agent")];
    expect(foldAgents).toHaveLength(2);
    expect(foldAgents[0]!.querySelector(".tl-head")).not.toBeNull();
    expect(foldAgents[1]!.querySelector(".tl-head")).toBeNull();
  });
});
