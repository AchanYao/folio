// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { parsePagePath, workspaceAgentFromSearch, workspacePath } from "../client/src/lib/page-route.js";
import { AppShell } from "../client/src/features/shell/app-shell.js";
import { DeckEntry } from "../client/src/features/overview/deck-entry.js";
import { CtxIndicator, computeCacheHitRate, computeContextPercent, contextPercentTone } from "../client/src/features/workspace-controls/ctx-indicator.js";
import { loadComposerPreference, saveComposerPreference } from "../client/src/features/workspace-controls/composer-prefs.js";
import { DailyControlBar } from "../client/src/features/workspace-controls/daily-control-bar.js";
import { ModelConfigPopover } from "../client/src/features/workspace-controls/model-config-popover.js";
import { QueueTray } from "../client/src/features/workspace-controls/queue-tray.js";
import { RewindDialog, supportedRewindModes } from "../client/src/features/workspace-controls/rewind-dialog.js";
import { detectCompletionTrigger, SlashMentionPopover } from "../client/src/features/workspace-controls/slash-mention-popover.js";
import { SubagentsStrip } from "../client/src/features/workspace-controls/subagents-strip.js";
import { ArchivedAgentBanner, ArchivedReadOnlyFooter, ManagedReadOnlyFooter } from "../client/src/views/workspace/archived-agent-banner.js";
import { useWorkspaceChat } from "../client/src/views/workspace/use-workspace-chat.js";
import { capabilitiesForDriver } from "../shared/dto/execution-driver.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";

let root: Root | null = null;

afterEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root?.unmount();
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  root?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

function makeProject(id: string, name: string): ProjectDto {
  return {
    id,
    name,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: "con_paseo",
    defaultCwd: "/repo",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    worktreeEnabled: false,
    worktreeBase: null,
    isDefault: id === "prj_default",
    version: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as ProjectDto["counts"],
  };
}

function makeConnection(id: string, driverType: "paseo" | "webhook", name: string): ConnectionDto {
  return {
    id,
    name,
    driverType,
    url: driverType === "paseo" ? "ws://127.0.0.1:6767/ws" : "https://hooks.example.test/x",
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
    observedAt: "2026-12-07T00:00:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    modelCatalog: null,
    capabilities: capabilitiesForDriver(driverType),
    agents: [],
  };
}

describe("workspace controls & daily control bar UI", () => {
  it("parses workspace route with agent query and does not highlight Manage in AppShell", () => {
    const path = workspacePath("con_1", "ws_2", "agt_3");
    expect(path).toBe("/workspaces/con_1/ws_2?agent=agt_3");
    expect(parsePagePath("/workspaces/con_1/ws_2")).toEqual({
      view: "workspace",
      taskId: null,
      workspace: { connectionId: "con_1", workspaceId: "ws_2" },
      pathname: "/workspaces/con_1/ws_2",
    });
    expect(workspaceAgentFromSearch("?agent=agt_3")).toBe("agt_3");

    const host = mount(createElement(AppShell, {
      demo: false,
      view: "workspace",
      inboxCount: 0,
      connections: [],
      onGo: vi.fn(),
      onOpenShare: vi.fn(),
      onShowTasks: vi.fn(),
      onOpenPending: vi.fn(),
      authRequired: false,
      onExpired: vi.fn(),
      onOpenSearch: vi.fn(),
      platform: "apple",
      search: null,
      contentRef: { current: null },
      extra: null,
      children: createElement("div", null, "workspace body"),
    }));

    const manageLinks = Array.from(host.querySelectorAll('[aria-current="page"]'));
    expect(manageLinks).toHaveLength(0);
    const manageTrigger = host.querySelector<HTMLButtonElement>(".hz-manage");
    expect(manageTrigger?.getAttribute("data-active")).toBeNull();
  });

  it("computes CTX % tones and renders em-dash when max context window is absent or zero", () => {
    expect(computeContextPercent(null)).toBeNull();
    expect(contextPercentTone(null)).toBe("neutral");
    expect(computeContextPercent({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, totalCostUsd: null, contextWindowUsedTokens: 0, contextWindowMaxTokens: 0 })).toBeNull();
    expect(computeContextPercent({ inputTokens: 10, cachedInputTokens: 5, outputTokens: 2, totalCostUsd: null, contextWindowUsedTokens: 500, contextWindowMaxTokens: 1000 })).toBe(50);
    expect(computeCacheHitRate({ inputTokens: 10, cachedInputTokens: 5, outputTokens: 2, totalCostUsd: null, contextWindowUsedTokens: 500, contextWindowMaxTokens: 1000 })).toBe("50.0%");
    expect(contextPercentTone(50)).toBe("neutral");
    expect(contextPercentTone(75)).toBe("warning");
    expect(contextPercentTone(92)).toBe("danger");

    const missing = mount(createElement(CtxIndicator, { usage: null }));
    expect(missing.textContent).toContain("—");
    expect(missing.textContent).not.toContain("0%");
  });

  it("persists composer prefs safely and degrades when localStorage throws", () => {
    saveComposerPreference("con_1", { provider: "codex", modelId: "gpt-5", modeId: "full", thinkingOptionId: "high", profileId: null });
    expect(loadComposerPreference("con_1")).toMatchObject({ provider: "codex", modelId: "gpt-5", thinkingOptionId: "high" });

    const getSpy = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => { throw new Error("quota"); });
    const setSpy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      expect(loadComposerPreference("con_1")).toBeNull();
      expect(() => saveComposerPreference("con_1", { provider: "claude", modelId: null, modeId: null, thinkingOptionId: null, profileId: null })).not.toThrow();
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it("renders DailyControlBar idle vs running split queue/steer and locks queue on staged cross-provider switch", () => {
    const onStop = vi.fn();
    const onTurnBehaviorChange = vi.fn();

    const runningHost = mount(createElement(DailyControlBar, {
      connectionId: "con_1",
      running: true,
      modelConfig: { provider: "codex", modelId: "gpt-5", modeId: null, thinkingOptionId: "high" },
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 50, totalCostUsd: null, contextWindowUsedTokens: 800, contextWindowMaxTokens: 1000 },
      turnBehavior: "queue",
      onTurnBehaviorChange,
      onStop,
      uploadSupported: true,
      onPickFiles: vi.fn(),
    }));
    const stopBtn = runningHost.querySelector<HTMLButtonElement>(".ws-stop-btn")!;
    expect(stopBtn).toBeTruthy();
    expect(stopBtn.getAttribute("aria-label")).toContain("停止");
    expect(runningHost.textContent).toContain("排队");
    expect(runningHost.textContent).toContain("80%");

    // Click split dropdown arrow -> steer option available
    const splitCaret = runningHost.querySelector<HTMLButtonElement>(".ws-split-caret")!;
    act(() => { splitCaret.click(); });
    const steerOpt = Array.from(runningHost.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find((btn) => btn.textContent?.includes("纠偏"));
    expect(steerOpt).toBeTruthy();
    act(() => { steerOpt!.click(); });
    expect(onTurnBehaviorChange).toHaveBeenCalledWith("steer");

    // With staged cross-provider switch, steer radio item is disabled and mode stays locked to queue
    const lockedHost = mount(createElement(DailyControlBar, {
      connectionId: "con_1",
      running: true,
      modelConfig: { provider: "codex", modelId: "gpt-5", modeId: null, thinkingOptionId: null },
      usage: null,
      stagedProviderSwitch: { provider: "claude", model: "claude-sonnet" },
      turnBehavior: "steer",
      onTurnBehaviorChange,
      onStop,
    }));
    expect(lockedHost.querySelector(".ws-split-send")?.getAttribute("data-mode")).toBe("queue");
    act(() => { lockedHost.querySelector<HTMLButtonElement>(".ws-split-caret")!.click(); });
    const lockedSteer = Array.from(lockedHost.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find((btn) => btn.textContent?.includes("纠偏"))!;
    expect(lockedSteer.disabled).toBe(true);
  });

  it("renders QueueTray promote/withdraw and hides SubagentsStrip completely when empty", () => {
    const emptySub = mount(createElement(SubagentsStrip, { subagents: [], onLoadTimeline: vi.fn() }));
    expect(emptySub.innerHTML).toBe("");

    const nonEmptySub = mount(createElement(SubagentsStrip, {
      subagents: [{
        id: "sub_1",
        source: "fleet",
        parentAgentId: "agt_1",
        parentSubagentId: null,
        provider: "codex",
        model: "gpt-5",
        title: "Helper",
        description: null,
        status: "running",
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        cwd: "/repo",
        workspaceId: "ws_1",
      }],
      onLoadTimeline: vi.fn().mockResolvedValue({ subagentId: "sub_1", source: "fleet", entries: [], hasOlder: false }),
    }));
    expect(nonEmptySub.textContent).toContain("子代理活动");

    const onPromote = vi.fn();
    const onWithdraw = vi.fn();
    const tray = mount(createElement(QueueTray, {
      items: [{ id: "m1", seq: 1, text: "Next prompt", enqueuedAt: "2026-12-07T00:00:00.000Z", attachmentCount: 0 }],
      onPromote,
      onWithdraw,
    }));
    const buttons = Array.from(tray.querySelectorAll<HTMLButtonElement>("button"));
    act(() => { buttons[0]!.click(); });
    act(() => { buttons[1]!.click(); });
    expect(onPromote).toHaveBeenCalledWith("m1");
    expect(onWithdraw).toHaveBeenCalledWith("m1");
  });

  it("gates RewindDialog files/both behind explicit confirmation checkbox and shows legacy ArchivedAgentBanner", () => {
    expect(supportedRewindModes({ supportsRewindConversation: true, supportsRewindFiles: false, supportsRewindBoth: true }))
      .toEqual(["conversation", "both"]);

    const onConfirm = vi.fn().mockResolvedValue(undefined);
    mount(createElement(RewindDialog, {
      open: true,
      modes: ["conversation", "files", "both"],
      onOpenChange: vi.fn(),
      onConfirm,
    }));
    // Select "files" radio
    const filesRadio = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
      .find((input) => input.value === "files")!;
    act(() => { filesRadio.click(); });
    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>(".ws-dialog-actions button"))
      .find((btn) => btn.textContent?.includes("确认回退"))!;
    expect(confirmBtn.disabled).toBe(true);
    const checkbox = document.querySelector<HTMLInputElement>('.ws-rewind-confirm input[type="checkbox"]')!;
    act(() => { checkbox.click(); });
    expect(confirmBtn.disabled).toBe(false);
    act(() => { confirmBtn.click(); });
    expect(onConfirm).toHaveBeenCalledWith("files", true);

    const onRestore = vi.fn();
    const banner = mount(createElement(ArchivedAgentBanner, {
      supportsNativeUnarchive: false,
      restoring: false,
      error: null,
      onRestore,
    }));
    expect(banner.textContent).toContain("只读");
    expect(banner.textContent).toContain("兼容路径恢复");
    act(() => { banner.querySelector<HTMLButtonElement>("button")!.click(); });
    expect(onRestore).toHaveBeenCalled();

    // B11.3: ManagedReadOnlyFooter vs ArchivedReadOnlyFooter use distinct copy
    const managedFooter = mount(createElement(ManagedReadOnlyFooter));
    expect(managedFooter.textContent).toContain("受管任务");
    expect(managedFooter.textContent).not.toContain("已归档");
    const archivedFooter = mount(createElement(ArchivedReadOnlyFooter));
    expect(archivedFooter.textContent).toContain("已归档");
  });

  it("blocks cross-provider profiles/selection when providerSwitchingSupported is false and keeps prefs clean on apply error", async () => {
    const onApplyInPlace = vi.fn().mockRejectedValue(new Error("apply boom"));
    const onStageProviderSwitch = vi.fn();
    const host = mount(createElement(ModelConfigPopover, {
      connectionId: "con_1",
      current: { provider: "codex", modelId: "gpt-5", modeId: null, thinkingOptionId: null },
      providers: [
        { id: "codex", label: "Codex", enabled: true, status: "ready", models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, thinkingOptions: [] }], modes: [] },
        { id: "claude", label: "Claude", enabled: true, status: "ready", models: [{ id: "claude-sonnet", label: "Sonnet", isDefault: true, thinkingOptions: [] }], modes: [] },
      ],
      profiles: [
        { id: "p_codex", name: "Codex Default", provider: "codex", model: "gpt-5", modeId: null, thinkingOptionId: null },
        { id: "p_claude", name: "Claude Fast", provider: "claude", model: "claude-sonnet", modeId: null, thinkingOptionId: null },
      ],
      providerSwitchingSupported: false,
      onApplyInPlace,
      onStageProviderSwitch,
    }));
    act(() => { host.querySelector<HTMLButtonElement>(".ws-model-capsule")!.click(); });
    // Cross-provider profile hidden when !providerSwitchingSupported
    expect(host.textContent).toContain("Codex Default");
    expect(host.textContent).not.toContain("Claude Fast");
    // Cross-provider option disabled
    const claudeOpt = Array.from(host.querySelectorAll<HTMLOptionElement>("option")).find((o) => o.value === "claude")!;
    expect(claudeOpt.disabled).toBe(true);
    // Apply error does not throw unhandled rejection or save preference
    const applyBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes("应用配置"))!;
    await act(async () => { applyBtn.click(); await Promise.resolve(); });
    expect(onApplyInPlace).toHaveBeenCalledTimes(1);
    expect(loadComposerPreference("con_1")).toBeNull();
  });

  it("enforces useWorkspaceChat INV-9 zero-fetch when visible=false", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    function Harness({ visible }: { visible: boolean }) {
      const chat = useWorkspaceChat({
        connectionId: "con_1",
        workspaceId: "ws_1",
        requestedAgentId: "agt_1",
        visible,
        onSelectAgentUrl: vi.fn(),
      });
      return createElement("div", null, String(chat.entries.length));
    }
    mount(createElement(Harness, { visible: false }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("detects / and @ triggers and lets DeckEntry select only Paseo hosts while hiding worktree on unsupported hosts", () => {
    expect(detectCompletionTrigger("/pl", 3)).toEqual({ kind: "slash", query: "pl", start: 0, end: 3 });
    expect(detectCompletionTrigger("check @src/ap", 13)).toEqual({ kind: "mention", query: "src/ap", start: 6, end: 13 });
    expect(detectCompletionTrigger("plain text", 10)).toBeNull();

    const popHost = mount(createElement(SlashMentionPopover, {
      trigger: { kind: "slash", query: "", start: 0, end: 1 },
      items: [{ id: "command:plan", label: "/plan", description: "Plan work", badge: "command", insertText: "/plan " }],
      selectedIndex: 0,
      onSelect: vi.fn(),
      onClose: vi.fn(),
    }));
    expect(popHost.textContent).toContain("/plan");

    // DeckEntry: Paseo hosts only (projects removed, Webhook excluded), Worktree off by default
    const projects = [makeProject("prj_default", "默认项目"), makeProject("prj_app", "应用项目")];
    const connections = [
      makeConnection("con_paseo", "paseo", "Mac Studio"),
      makeConnection("con_hook", "webhook", "CI Hook"),
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ directories: [], entries: [], error: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const deck = mount(createElement(DeckEntry, {
      projects,
      connections,
      templates: [],
      onChanged: vi.fn(),
      onOpenTask: vi.fn(),
      onOpenCreateTask: vi.fn(),
      onOpenWorkspace: vi.fn(),
    }));
    const anchor = deck.querySelector<HTMLButtonElement>(".anchor-chip")!;
    act(() => { anchor.click(); });
    expect(deck.textContent).toContain("Mac Studio");
    expect(deck.textContent).not.toContain("CI Hook");
    expect(deck.textContent).not.toContain("应用项目");

    // S3: host with capabilities.worktree = false hides host worktree toggle
    const noWtConn = makeConnection("con_nowt", "paseo", "Plain Dir Host");
    noWtConn.capabilities = { ...capabilitiesForDriver("paseo"), worktree: false };
    const deckNoWt = mount(createElement(DeckEntry, {
      projects: [],
      connections: [noWtConn],
      templates: [],
      onChanged: vi.fn(),
      onOpenTask: vi.fn(),
      onOpenCreateTask: vi.fn(),
      onOpenWorkspace: vi.fn(),
    }));
    expect(deckNoWt.textContent).not.toContain("Worktree");
  });
});
