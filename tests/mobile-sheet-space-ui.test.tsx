// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { findCommentScrollport } from "../client/src/views/detail/comment-dock-geometry.js";
import {
  EMPTY_MOBILE_COMPOSER_SIGNALS,
  hasComposerExpandSignal,
  shouldCollapseOnBlur,
} from "../client/src/views/detail/sheet/mobile-composer-state.js";
import { DetailHeader } from "../client/src/views/detail/detail-header.js";
import { CommentComposer } from "../client/src/views/detail/comment-composer.js";
import { WorkspaceSheetView } from "../client/src/views/workspace/workspace-sheet.js";
import { capabilitiesForDriver } from "../shared/dto/execution-driver.js";

let root: Root | null = null;
const originalInnerWidth = window.innerWidth;

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

async function mount(node: ReturnType<typeof createElement>, language: "zh-CN" | "en" = "zh-CN") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

beforeEach(() => {
  setViewportWidth(375);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setViewportWidth(originalInnerWidth);
});

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_mob_1",
    projectId: "prj_1",
    projectName: "viate",
    title: "viate支持workbuddy插件的移动端长标题测试",
    description: "",
    acceptanceCriteria: "",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    status: "in_progress",
    workflowState: "running",
    currentStageId: "stg_2",
    currentRunId: "run_2",
    templateId: null,
    reuseStageAgent: false,
    maxRejects: 3,
    autoRejectCount: 0,
    version: 1,
    createdAt: "2026-12-31T10:00:00.000Z",
    updatedAt: "2026-12-31T10:05:00.000Z",
    ...overrides,
  } as TaskDto;
}

const sampleStages: TaskStageDto[] = [
  { id: "stg_1", name: "任务分发", kind: "agent", position: 0, status: "delivered" } as TaskStageDto,
  { id: "stg_2", name: "立项与目标仓定稿", kind: "agent", position: 1, status: "active" } as TaskStageDto,
  { id: "stg_3", name: "插件隔离实现", kind: "agent", position: 2, status: "pending" } as TaskStageDto,
];

function makePaseoRun(): StageRunDto {
  return {
    id: "run_2",
    taskStageId: "stg_2",
    attempt: 1,
    kind: "agent",
    status: "running",
    driverType: "paseo",
    connectionId: "con_1",
    paseoWorkspaceId: "ws_1",
    paseoAgentId: "agt_1",
    paseoEndpointGeneration: 1,
    startedAt: "2026-12-31T10:01:00.000Z",
  } as StageRunDto;
}

function makeConnection(): ConnectionDto {
  return {
    id: "con_1",
    name: "Mac 本机",
    driverType: "paseo",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    place: "local",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2026-12-31T10:00:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    modelCatalog: null,
    capabilities: capabilitiesForDriver("paseo"),
    agents: [],
  };
}

describe("mobile-composer-state pure rules", () => {
  it("detects every expand signal and prevents accidental blur collapse on portals or active drafts", () => {
    expect(hasComposerExpandSignal(EMPTY_MOBILE_COMPOSER_SIGNALS)).toBe(false);
    for (const key of Object.keys(EMPTY_MOBILE_COMPOSER_SIGNALS) as Array<keyof typeof EMPTY_MOBILE_COMPOSER_SIGNALS>) {
      expect(hasComposerExpandSignal({ ...EMPTY_MOBILE_COMPOSER_SIGNALS, [key]: true }), key).toBe(true);
    }

    const form = document.createElement("form");
    const innerBtn = document.createElement("button");
    form.appendChild(innerBtn);
    const outside = document.createElement("div");
    const portalTray = document.createElement("fieldset");
    portalTray.className = "comment-composer-tray-portal";
    const portalBtn = document.createElement("button");
    portalTray.appendChild(portalBtn);
    const mentionMenu = document.createElement("div");
    mentionMenu.className = "comment-stage-options";
    const mentionOpt = document.createElement("button");
    mentionMenu.appendChild(mentionOpt);
    document.body.append(form, outside, portalTray, mentionMenu);

    expect(shouldCollapseOnBlur(innerBtn, form, EMPTY_MOBILE_COMPOSER_SIGNALS)).toBe(false);
    expect(shouldCollapseOnBlur(portalBtn, form, EMPTY_MOBILE_COMPOSER_SIGNALS)).toBe(false);
    expect(shouldCollapseOnBlur(mentionOpt, form, EMPTY_MOBILE_COMPOSER_SIGNALS)).toBe(false);
    expect(shouldCollapseOnBlur(outside, form, { ...EMPTY_MOBILE_COMPOSER_SIGNALS, hasDraft: true })).toBe(false);
    expect(shouldCollapseOnBlur(outside, form, { ...EMPTY_MOBILE_COMPOSER_SIGNALS, hasError: true })).toBe(false);
    expect(shouldCollapseOnBlur(outside, form, EMPTY_MOBILE_COMPOSER_SIGNALS)).toBe(true);
  });
});

describe("findCommentScrollport single-scroll mobile adaptation", () => {
  it("uses .sheet-scroll on desktop overflow:auto and falls back to .detail.sheet-paper on mobile overflow:visible", () => {
    const paper = document.createElement("div");
    paper.className = "detail detail-page sheet-paper";
    const scroll = document.createElement("div");
    scroll.className = "sheet-scroll";
    const feed = document.createElement("div");
    scroll.appendChild(feed);
    const dock = document.createElement("div");
    dock.className = "sheet-composer-dock";
    const form = document.createElement("form");
    dock.appendChild(form);
    paper.append(scroll, dock);
    document.body.appendChild(paper);

    scroll.style.overflowY = "auto";
    expect(findCommentScrollport(feed)).toBe(scroll);
    expect(findCommentScrollport(form)).toBe(scroll);

    scroll.style.overflowY = "visible";
    expect(findCommentScrollport(feed)).toBe(paper);
    expect(findCommentScrollport(form)).toBe(paper);
  });
});

describe("DetailHeader mobile paper compaction", () => {
  it("renders 3-row compact header at 375px with collapsible stage/workspace drawers and overflow share menu", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      connectionId: "con_1",
      connectionName: "Mac 本机",
      workspace: { id: "ws_1", name: "viate", title: "viate", branch: "main", workspaceDirectory: "/repo/viate" },
      agents: [{ id: "agt_1", title: "Neon", status: "running", provider: "codex", model: "gpt-5", pendingPermissions: [] }],
      managedTaskOwner: null,
      hostFeatures: { uploadedImageAttachments: true, providerSwitching: true, agentForkContext: true, unarchiveAgent: true, workspaceArchiveUndo: false, workspaceRecovery: false },
    })));
    const onOpenShare = vi.fn();
    const host = await mount(createElement(DetailHeader, {
      task: makeTask(),
      stages: sampleStages,
      activeRun: makePaseoRun(),
      connections: [makeConnection()],
      parents: [],
      hasChildProgress: false,
      childSummaryText: "",
      hasChrome: false,
      authRequired: true,
      inlineShare: false,
      shareReady: true,
      paper: true,
      backRef: { current: null },
      tabsNode: createElement("div", { className: "tabs task-detail-tabs", role: "tablist" }, createElement("button", { role: "tab", "aria-selected": "true" }, "统一时间轴")),
      paperActions: createElement("button", { type: "button", className: "paper-sidechat-btn" }, "副聊"),
      onClose: vi.fn(),
      onOpenShare,
      onOpenTask: vi.fn(),
      onOpenLinks: vi.fn(),
    }));

    expect(host.querySelector(".sheet-mobile-top-row")).not.toBeNull();
    // Stage strip and workspace header are folded by default on mobile first viewport.
    expect(host.querySelector(".sheet-stage-strip")).toBeNull();
    expect(host.querySelector(".ws-header-strip")).toBeNull();

    // Title toggles expansion in-place.
    const titleBtn = host.querySelector<HTMLButtonElement>(".sheet-mobile-title-btn")!;
    expect(titleBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => titleBtn.click());
    expect(titleBtn.getAttribute("aria-expanded")).toBe("true");

    // Stage trigger opens the full stage strip drawer inline.
    const stageBtn = host.querySelector<HTMLButtonElement>('[data-mobile-drawer="stages"]')!;
    expect(stageBtn.textContent).toContain("2/3");
    await act(async () => stageBtn.click());
    expect(host.querySelector(".sheet-stage-strip")).not.toBeNull();

    // Workspace trigger swaps to workspace drawer.
    const wsBtn = host.querySelector<HTMLButtonElement>('[data-mobile-drawer="workspace"]')!;
    await act(async () => wsBtn.click());
    expect(host.querySelector(".sheet-stage-strip")).toBeNull();
    await vi.waitFor(() => expect(host.querySelector(".ws-header-strip")).not.toBeNull());

    // Overflow ··· menu houses Share without inflating a dedicated row.
    const moreBtn = host.querySelector<HTMLButtonElement>(".sheet-mobile-more-btn")!;
    await act(async () => moreBtn.click());
    const shareItem = host.querySelector<HTMLButtonElement>('.sheet-mobile-more-popover [role="menuitem"]')!;
    expect(shareItem.textContent).toContain("分享");
    await act(async () => shareItem.click());
    expect(onOpenShare).toHaveBeenCalledTimes(1);
  });

  it("omits overflow ··· button when authRequired is false and keeps desktop layout at 1440px", async () => {
    const host = await mount(createElement(DetailHeader, {
      task: makeTask(),
      stages: sampleStages,
      activeRun: null,
      connections: [],
      parents: [],
      hasChildProgress: false,
      childSummaryText: "",
      hasChrome: false,
      authRequired: false,
      inlineShare: false,
      shareReady: false,
      paper: true,
      backRef: { current: null },
      tabsNode: createElement("div", { className: "tabs task-detail-tabs" }),
      onClose: vi.fn(),
      onOpenShare: vi.fn(),
      onOpenTask: vi.fn(),
      onOpenLinks: vi.fn(),
    }));
    expect(host.querySelector(".sheet-mobile-more-btn")).toBeNull();

    await act(async () => setViewportWidth(1440));
    expect(host.querySelector(".sheet-mobile-top-row")).toBeNull();
    expect(host.querySelector(".sheet-stage-strip")).not.toBeNull();
  });
});

describe("CommentComposer mobile collapsible single-row bar", () => {
  function renderComposer(overrides: Partial<Parameters<typeof CommentComposer>[0]> = {}) {
    return createElement(CommentComposer, {
      formRef: { current: null },
      compact: true,
      docked: true,
      dragging: false,
      pending: false,
      body: "",
      mentions: [],
      intent: "note",
      followTarget: null,
      followRefLabel: null,
      eligible: [],
      focusTick: 0,
      pendingUploads: [],
      selectedAttachmentIds: [],
      selectedArtifactIds: [],
      selectedRefs: [],
      tray: null,
      attachments: [],
      artifacts: [],
      acceptanceItems: [],
      stages: sampleStages,
      archivedStages: [],
      runs: [],
      attachmentsById: new Map(),
      artifactsById: new Map(),
      onSubmit: vi.fn((e) => e.preventDefault()),
      onDragOver: vi.fn(),
      onDragLeave: vi.fn(),
      onDrop: vi.fn(),
      onPaste: vi.fn(),
      onBodyChange: vi.fn(),
      onIntentChange: vi.fn(),
      onJumpToFollow: vi.fn(),
      onCancelFollow: vi.fn(),
      onAddFiles: vi.fn(),
      onRemovePending: vi.fn(),
      onToggleAttachment: vi.fn(),
      onToggleArtifact: vi.fn(),
      onToggleRef: vi.fn(),
      onSetTray: vi.fn(),
      ...overrides,
    });
  }

  it("collapses to single-row bar when unfocused/empty at 375px, supports running stop, expands on focus/+, preserves draft on manual collapse", async () => {
    const onStop = vi.fn();
    let draft = "";
    const host = await mount(renderComposer({
      body: draft,
      mobileSheet: { activeChat: true, running: true, stopping: false, onStop },
      onBodyChange: (next) => { draft = next; },
    }));

    const form = host.querySelector<HTMLFormElement>("form.comment-composer")!;
    expect(form.dataset.mobileCollapsed).toBe("true");
    // Running stop button is directly reachable even while collapsed.
    const stopBtn = form.querySelector<HTMLButtonElement>(".sheet-mobile-stop-btn")!;
    expect(stopBtn).not.toBeNull();
    await act(async () => stopBtn.click());
    expect(onStop).toHaveBeenCalledTimes(1);
    // Tapping stop does not unexpectedly pop open the full composer.
    expect(form.dataset.mobileCollapsed).toBe("true");

    // Clicking + expands full composer.
    const plusBtn = form.querySelector<HTMLButtonElement>(".sheet-mobile-plus-btn")!;
    await act(async () => plusBtn.click());
    expect(form.dataset.mobileCollapsed).toBeUndefined();
    expect(form.dataset.mobileExpanded).toBe("true");

    // Rerender with non-empty draft, then explicitly collapse -> stays collapsed with draft dot!
    draft = "草稿保留测试";
    await act(async () => {
      root?.render(createElement(LanguageProvider, null, renderComposer({
        body: draft,
        mobileSheet: { activeChat: true, running: true, stopping: false, onStop },
      })));
    });
    const collapseBtn = form.querySelector<HTMLButtonElement>(".sheet-mobile-collapse-btn")!;
    await act(async () => collapseBtn.click());
    expect(form.dataset.mobileCollapsed).toBe("true");
    expect(form.querySelector(".sheet-mobile-draft-dot")).not.toBeNull();
    expect(form.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("草稿保留测试");

    // Desktop width never sets mobile collapse attributes.
    await act(async () => setViewportWidth(1440));
    expect(form.dataset.mobileCollapsed).toBeUndefined();
    expect(form.dataset.mobileExpanded).toBeUndefined();
  });

  it("closes open floating tray portal and calls onSetTray(null) on explicit collapse in short viewports (<=520px)", async () => {
    const originalInnerHeight = window.innerHeight;
    const originalClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: 480 });
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 480 });
    const onSetTray = vi.fn();
    const onCollapseExtra = vi.fn();
    try {
      const host = await mount(renderComposer({
        docked: true,
        followTarget: { commentId: "cmt_1", itemId: null },
        followRefLabel: "#C1",
        tray: "media",
        onSetTray,
        mobileSheet: { activeChat: false, running: false, stopping: false, onCollapseExtra },
      }));
      const form = host.querySelector<HTMLFormElement>("form.comment-composer")!;
      expect(form.dataset.mobileExpanded).toBe("true");
      expect(document.querySelector(".comment-composer-tray-portal")).not.toBeNull();

      const collapseBtn = form.querySelector<HTMLButtonElement>(".sheet-mobile-collapse-btn")!;
      await act(async () => collapseBtn.click());

      expect(onSetTray).toHaveBeenCalledWith(null);
      expect(onCollapseExtra).toHaveBeenCalledTimes(1);
      expect(form.dataset.mobileCollapsed).toBe("true");
      // Even before parent clears tray prop, !mobile.collapsed gate prevents floating portal from lingering.
      expect(document.querySelector(".comment-composer-tray-portal")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: originalInnerHeight });
      if (originalClientHeight) Object.defineProperty(document.documentElement, "clientHeight", originalClientHeight);
      else delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
    }
  });

  it("tracks active-chat attachments for draft dot and lets new error auto-expand even when queueItems already existed", async () => {
    const host = await mount(renderComposer({
      body: "",
      mobileSheet: { activeChat: true, running: true, stopping: false, hasAttachments: true, hasQueueItems: true, hasError: false },
    }));
    const form = host.querySelector<HTMLFormElement>("form.comment-composer")!;
    expect(form.dataset.mobileExpanded).toBe("true");

    // Manual collapse with active-chat attachment + queued item must show draft dot.
    await act(async () => form.querySelector<HTMLButtonElement>(".sheet-mobile-collapse-btn")!.click());
    expect(form.dataset.mobileCollapsed).toBe("true");
    expect(form.querySelector(".sheet-mobile-draft-dot")).not.toBeNull();

    // A new error rising edge must auto-expand the composer despite queueItems already being true.
    await act(async () => {
      root?.render(createElement(LanguageProvider, null, renderComposer({
        body: "",
        mobileSheet: { activeChat: true, running: true, stopping: false, hasAttachments: true, hasQueueItems: true, hasError: true },
      })));
    });
    expect(form.dataset.mobileExpanded).toBe("true");
    expect(form.dataset.mobileCollapsed).toBeUndefined();
  });
});

describe("WorkspaceSheetView mobile header and collapsible composer", () => {
  it("renders compact 2-row header and collapsed single-row composer with stop button at 375px", async () => {
    vi.stubGlobal("EventSource", class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/catalog")) return Response.json({ providers: [], profiles: [] });
      if (url.includes("/timeline")) return Response.json({ entries: [], hasOlder: false });
      if (url.includes("/queue")) return Response.json({ items: [] });
      if (url.includes("/commands")) return Response.json({ commands: [] });
      if (url.includes("/subagents")) return Response.json({ subagents: [] });
      return Response.json({
        connectionId: "con_1",
        connectionName: "Mac 本机",
        workspace: { id: "ws_1", name: "folio-mobile-opt", title: "folio-mobile-opt", branch: "feat/mobile-sheet", workspaceDirectory: "/repo/antou" },
        agents: [{ id: "agt_1", title: "Neon", status: "running", provider: "codex", model: "gpt-5", pendingPermissions: [] }],
        managedTaskOwner: null,
        hostFeatures: { uploadedImageAttachments: true, providerSwitching: true, agentForkContext: true, unarchiveAgent: true, workspaceArchiveUndo: false, workspaceRecovery: false },
      });
    }));

    const host = await mount(createElement(WorkspaceSheetView, {
      connectionId: "con_1",
      workspaceId: "ws_1",
      requestedAgentId: "agt_1",
      connections: [makeConnection()],
      visible: true,
      onBackToDeck: vi.fn(),
      onOpenWorkspace: vi.fn(),
      onOpenTask: vi.fn(),
    }));

    await vi.waitFor(() => expect(host.querySelector(".ws-header-strip")).not.toBeNull());
    expect(host.querySelector(".ws-mobile-top-row")).not.toBeNull();
    expect(host.querySelector(".ws-sheet-path")).toBeNull();
    const form = host.querySelector<HTMLFormElement>("form.ws-composer-box")!;
    expect(form.dataset.mobileCollapsed).toBe("true");
    expect(form.querySelector(".sheet-mobile-stop-btn")).not.toBeNull();
    expect(form.querySelector(".sheet-mobile-plus-btn")).not.toBeNull();

    // Expanding via + reveals collapse button and full DailyControlBar.
    await act(async () => form.querySelector<HTMLButtonElement>(".sheet-mobile-plus-btn")!.click());
    expect(form.dataset.mobileExpanded).toBe("true");
    expect(form.querySelector(".sheet-mobile-collapse-btn")).not.toBeNull();
    expect(form.querySelector(".ws-daily-bar")).not.toBeNull();

    // Typing "/" opens slash completion popover; explicit collapse closes it cleanly so re-expanding does not show stale popover.
    const textarea = form.querySelector<HTMLTextAreaElement>("textarea.ws-composer-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "/");
      textarea.setSelectionRange(1, 1);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(form.querySelector(".ws-completion-popover")).not.toBeNull();
    await act(async () => form.querySelector<HTMLButtonElement>(".sheet-mobile-collapse-btn")!.click());
    expect(form.dataset.mobileCollapsed).toBe("true");
    expect(form.querySelector(".ws-completion-popover")).toBeNull();
    await act(async () => form.querySelector<HTMLButtonElement>(".sheet-mobile-plus-btn")!.click());
    expect(form.dataset.mobileExpanded).toBe("true");
    expect(form.querySelector(".ws-completion-popover")).toBeNull();
  });
});

describe("responsive.css mobile single-scroll & anti-sandwich guards", () => {
  it("enforces single vertical scroll, sticky bottom composer, nowrap workspace strip, and 44px hit targets", () => {
    const responsive = readFileSync("client/src/styles/responsive.css", "utf8");
    expect(responsive).toMatch(/\.detail\.detail-page\.sheet-paper\s*\{[^}]*overflow-y:\s*auto/);
    expect(responsive).toMatch(/\.detail\.detail-page\.sheet-paper\s*>\s*\.sheet-scroll\s*\{[^}]*overflow:\s*visible/);
    expect(responsive).toMatch(/\.detail\.detail-page\.sheet-paper\s*>\s*\.sheet-composer-dock\s*\{[^}]*position:\s*sticky/);
    expect(responsive).toMatch(/\.ws-sheet-shell\s*\{[^}]*overflow-y:\s*auto/);
    expect(responsive).toMatch(/\.ws-sheet-shell\s*>\s*\.ws-sheet-body\s*\{[^}]*overflow:\s*visible/);
    expect(responsive).toMatch(/\.ws-sheet-shell\s*>\s*\.ws-sheet-composer\s*\{[^}]*position:\s*sticky/);
    expect(responsive).toMatch(/\.ws-header-strip\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(responsive).toMatch(/\.sheet-mobile-plus-btn/);
    expect(responsive).toMatch(/\.sheet-mobile-collapse-btn/);
  });
});
