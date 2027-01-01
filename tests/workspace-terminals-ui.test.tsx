// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import WorkspaceToolsOverlay from "../client/src/features/workspace-tools/workspace-tools-overlay.js";
import {
  applyStickyCtrl,
  splitInputIntoUtf8Chunks,
} from "../client/src/features/workspace-tools/terminal/terminal-protocol.js";
import { readAppearancePalette } from "../client/appearance-html.js";
import { resolveTerminalTheme } from "../client/src/features/workspace-tools/terminal/terminal-theme.js";
import { resetRememberedTerminalSelectionForTest } from "../client/src/features/workspace-tools/terminal/use-workspace-terminal.js";
import type { WorkspaceTerminalItemDto } from "../shared/dto/workspace-terminals.js";
import type {
  WorkspaceGitDiffResponseDto,
  WorkspaceToolsStatusDto,
  WorkspaceTreeResponseDto,
} from "../shared/dto/workspace-tools.js";

const toolsApiMocks = vi.hoisted(() => ({
  fetchWorkspaceStatus: vi.fn(),
  fetchWorkspaceTree: vi.fn(),
  fetchWorkspaceFile: vi.fn(),
  saveWorkspaceFile: vi.fn(),
  fetchWorkspaceGitDiff: vi.fn(),
}));

const termApiMocks = vi.hoisted(() => ({
  fetchWorkspaceTerminals: vi.fn(),
  createWorkspaceTerminal: vi.fn(),
  deleteWorkspaceTerminal: vi.fn(),
  issueWorkspaceTerminalTicket: vi.fn(),
  buildWorkspaceTerminalWsUrl: vi.fn((taskId: string, terminalId: string, ticket: string) =>
    `ws://127.0.0.1:47321/api/tasks/${taskId}/workspace/terminals/${terminalId}/ws?ticket=${ticket}`,
  ),
}));

const xtermMockState = vi.hoisted(() => ({
  instances: [] as Array<{
    options: Record<string, unknown>;
    cols: number;
    rows: number;
    writes: Uint8Array[];
    resets: number;
    focused: number;
    disposed: boolean;
    textarea: HTMLTextAreaElement | null;
    emitData: (data: string) => void;
  }>,
  fitCalls: 0,
}));

vi.mock("../client/src/features/workspace-tools/api.js", () => toolsApiMocks);
vi.mock("../client/src/features/workspace-tools/terminal/api.js", () => termApiMocks);
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("../client/src/features/workspace-tools/terminal/workspace-terminal.css", () => ({}));

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    private dataListeners = new Set<(d: string) => void>();
    private record: (typeof xtermMockState.instances)[number];

    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      this.record = {
        options: this.options,
        cols: this.cols,
        rows: this.rows,
        writes: [],
        resets: 0,
        focused: 0,
        disposed: false,
        textarea: null,
        emitData: (data: string) => {
          for (const listener of this.dataListeners) listener(data);
        },
      };
      xtermMockState.instances.push(this.record);
    }

    loadAddon(addon: { activate?: (t: MockTerminal) => void }) {
      addon.activate?.(this);
    }

    open(container: HTMLElement) {
      const textarea = document.createElement("textarea");
      textarea.className = "xterm-helper-textarea";
      container.appendChild(textarea);
      this.record.textarea = textarea;
    }

    write(data: Uint8Array | string) {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
      this.record.writes.push(bytes);
    }

    reset() {
      this.record.resets += 1;
    }

    focus() {
      this.record.focused += 1;
      this.record.textarea?.focus();
    }

    onData(listener: (d: string) => void) {
      this.dataListeners.add(listener);
      return { dispose: () => { this.dataListeners.delete(listener); } };
    }

    dispose() {
      this.record.disposed = true;
      this.dataListeners.clear();
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => {
  class MockFitAddon {
    private term: { cols: number; rows: number } | null = null;
    activate(term: { cols: number; rows: number }) {
      this.term = term;
    }
    fit() {
      xtermMockState.fitCalls += 1;
      if (this.term) {
        this.term.cols = 110;
        this.term.rows = 32;
      }
    }
  }
  return { FitAddon: MockFitAddon };
});

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  binaryType = "blob";
  readyState = MockWebSocket.OPEN;
  sent: string[] = [];
  closedWith: number | null = null;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.closedWith = code;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code } as CloseEvent);
  }

  emitMessage(data: string | ArrayBuffer) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

const sampleStatus: WorkspaceToolsStatusDto = {
  taskId: "tsk_1",
  stageRunId: "run_1",
  workspaceId: "ws_1",
  connectionName: "Mac 本机",
  cwdDisplay: "folio",
  rootPath: "/repo/wt1",
  isGit: true,
  isWorktree: true,
  branch: "feat/b2-t7",
  baseRef: "main",
  isDirty: false,
  aheadBehind: { ahead: 0, behind: 0 },
  worktreeRelativeCwd: "",
  gitError: null,
};

const sampleTree: WorkspaceTreeResponseDto = {
  stageRunId: "run_1",
  path: ".",
  ignoredHiddenCount: 0,
  entries: [],
};

const sampleDiff: WorkspaceGitDiffResponseDto = {
  stageRunId: "run_1",
  status: sampleStatus,
  mode: "uncommitted",
  ignoreWhitespace: false,
  diffTooLarge: false,
  errorCode: null,
  errorMessage: null,
  files: [],
};

let root: Root | null = null;

beforeEach(() => {
  MockWebSocket.instances = [];
  xtermMockState.instances = [];
  xtermMockState.fitCalls = 0;
  resetRememberedTerminalSelectionForTest();
  vi.stubGlobal("WebSocket", MockWebSocket);
  toolsApiMocks.fetchWorkspaceStatus.mockResolvedValue(sampleStatus);
  toolsApiMocks.fetchWorkspaceTree.mockResolvedValue(sampleTree);
  toolsApiMocks.fetchWorkspaceGitDiff.mockResolvedValue(sampleDiff);
});

afterEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  root?.unmount();
  root = null;
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-style");
  localStorage.clear();
  vi.clearAllMocks();
});

function mount(node: ReactElement): HTMLDivElement {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  act(() => {
    root?.unmount();
  });
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

// Settles one turn of microtasks/macrotasks for negative assertions (verifying nothing appeared/fired).
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

// Polls under act() until an async UI/state readiness assertion succeeds (repo convention: vi.waitFor).
// Keeping the short tick inside act() prevents React.lazy / effect resolutions from firing outside act().
async function waitForReady(assertion: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 10));
    });
    assertion();
  }, { timeout: 2000, interval: 0 });
}

function findButton(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(text));
}

describe("workspace terminals UI (AC-1 ~ AC-6, v1.1 contract)", () => {
  it("hides Terminal tab for Webhook (supportsTerminal=false) and Demo mode, and renders honest unsupported fallback with native link", async () => {
    // Webhook: no terminal tab
    const hostWebhook = mount(
      createElement(WorkspaceToolsOverlay, {
        taskId: "tsk_1",
        stageRunId: "run_1",
        connectionName: "Webhook",
        initialTab: "files",
        openRequest: null,
        cachedStatus: sampleStatus,
        supportsTerminal: false,
        demo: false,
        onStatusLoaded: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await flush();
    expect(findButton(hostWebhook, "终端")).toBeUndefined();

    // Demo mode: no terminal tab, zero terminal API calls
    const hostDemo = mount(
      createElement(WorkspaceToolsOverlay, {
        taskId: "tsk_1",
        stageRunId: "run_1",
        connectionName: "Demo",
        initialTab: "terminal",
        openRequest: null,
        cachedStatus: sampleStatus,
        supportsTerminal: true,
        demo: true,
        onStatusLoaded: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await flush();
    expect(findButton(hostDemo, "终端")).toBeUndefined();
    expect(termApiMocks.fetchWorkspaceTerminals).not.toHaveBeenCalled();

    // Host unsupported: shows honest explanation + native Paseo external link
    termApiMocks.fetchWorkspaceTerminals.mockResolvedValue({
      supported: false,
      unsupportedReason: "host_unsupported",
      maxTerminals: 6,
      stageRunId: "run_1",
      workspaceId: "ws_1",
      terminals: [],
    });
    const hostUnsup = mount(
      createElement(WorkspaceToolsOverlay, {
        taskId: "tsk_1",
        stageRunId: "run_1",
        connectionName: "Mac 本机",
        initialTab: "terminal",
        openRequest: null,
        cachedStatus: sampleStatus,
        supportsTerminal: true,
        demo: false,
        workspaceUrl: "https://paseo.example/ws/ws_1",
        onStatusLoaded: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await waitForReady(() => {
      expect(hostUnsup.textContent).toContain("不支持工作区终端");
      expect(hostUnsup.querySelector<HTMLAnchorElement>('a[href="https://paseo.example/ws/ws_1"]')).not.toBeNull();
    });
    const extLink = hostUnsup.querySelector<HTMLAnchorElement>('a[href="https://paseo.example/ws/ws_1"]');
    expect(extLink).not.toBeNull();
    expect(extLink!.classList.contains("ui-button")).toBe(true);
    expect(extLink!.classList.contains("inline-flex")).toBe(true);
    expect(extLink!.classList.contains("ui-button-outline")).toBe(false);
    expect(extLink!.classList.contains("ui-button-sm")).toBe(false);

    // List error fallback also renders external link through Button(asChild)
    termApiMocks.fetchWorkspaceTerminals.mockRejectedValueOnce(new Error("Host offline"));
    const hostErr = mount(
      createElement(WorkspaceToolsOverlay, {
        taskId: "tsk_1",
        stageRunId: "run_1",
        connectionName: "Mac 本机",
        initialTab: "terminal",
        openRequest: null,
        cachedStatus: sampleStatus,
        supportsTerminal: true,
        demo: false,
        workspaceUrl: "https://paseo.example/ws/ws_1",
        onStatusLoaded: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await waitForReady(() => {
      expect(findButton(hostErr, "重试")).toBeDefined();
      expect(hostErr.querySelector<HTMLAnchorElement>('a[href="https://paseo.example/ws/ws_1"]')).not.toBeNull();
    });
    const errExtLink = hostErr.querySelector<HTMLAnchorElement>('a[href="https://paseo.example/ws/ws_1"]');
    expect(errExtLink).not.toBeNull();
    expect(errExtLink!.classList.contains("ui-button")).toBe(true);
    expect(errExtLink!.classList.contains("inline-flex")).toBe(true);
    expect(errExtLink!.classList.contains("ui-button-outline")).toBe(false);
    expect(errExtLink!.classList.contains("ui-button-sm")).toBe(false);
  });

  it("completes multi-tab lifecycle, replay before ready (v1.1 #4), external kill confirmation, and Esc focus isolation (v1.1 #6)", async () => {
    const extTerm: WorkspaceTerminalItemDto = {
      id: "term_ext_1",
      name: "zsh",
      title: "External",
      cwdDisplay: "wt1",
      workspaceId: "ws_1",
      createdAt: "2027-01-01T10:00:00.000Z",
      isScript: false,
      origin: "external",
    };
    const folioTerm: WorkspaceTerminalItemDto = {
      id: "term_folio_2",
      name: "shell-2",
      title: null,
      cwdDisplay: "wt1",
      workspaceId: "ws_1",
      createdAt: "2027-01-01T10:01:00.000Z",
      isScript: false,
      origin: "folio",
    };

    termApiMocks.fetchWorkspaceTerminals.mockResolvedValue({
      supported: true,
      unsupportedReason: null,
      maxTerminals: 6,
      stageRunId: "run_1",
      workspaceId: "ws_1",
      terminals: [extTerm],
    });
    termApiMocks.createWorkspaceTerminal.mockResolvedValue({
      stageRunId: "run_1",
      terminal: folioTerm,
    });
    termApiMocks.deleteWorkspaceTerminal.mockResolvedValue({ ok: true, terminalId: extTerm.id });
    termApiMocks.issueWorkspaceTerminalTicket.mockImplementation(async (_t, terminalId) => ({
      ticket: `tk_${terminalId}`,
      expiresAt: "2027-01-01T10:10:00.000Z",
      stageRunId: "run_1",
      terminalId,
    }));

    const onClose = vi.fn();
    const globalEscSpy = vi.fn();
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") globalEscSpy();
    };
    window.addEventListener("keydown", onGlobalKeyDown);

    try {
      const host = mount(
        createElement(WorkspaceToolsOverlay, {
          taskId: "tsk_1",
          stageRunId: "run_1",
          connectionName: "Mac 本机",
          initialTab: "terminal",
          openRequest: null,
          cachedStatus: sampleStatus,
          supportsTerminal: true,
          demo: false,
          onStatusLoaded: vi.fn(),
          onClose,
        }),
      );
      await waitForReady(() => {
        expect(MockWebSocket.instances.length).toBe(1);
        expect(xtermMockState.instances.length).toBe(1);
        expect(xtermMockState.instances[0]?.textarea).not.toBeNull();
        expect(host.querySelector<HTMLElement>('[data-ws-terminal-viewport="true"]')).not.toBeNull();
      });

      // Connected to first terminal
      expect(MockWebSocket.instances.length).toBe(1);
      const ws1 = MockWebSocket.instances[0]!;
      const term1 = xtermMockState.instances[0]!;

      // Give viewport non-zero dimensions so fitAndClaim emits resize(claim)
      const viewportEl = host.querySelector<HTMLElement>('[data-ws-terminal-viewport="true"]')!;
      Object.defineProperty(viewportEl, "clientWidth", { configurable: true, value: 800 });
      Object.defineProperty(viewportEl, "clientHeight", { configurable: true, value: 400 });

      // v1.1 #4: Replay arrives BEFORE `ready` -> reset() + immediate binary write + resize(claim)
      act(() => {
        ws1.emitMessage(JSON.stringify({ type: "replay_begin", rows: 24, cols: 80 }));
        ws1.emitMessage(new TextEncoder().encode("hello replay\r\n").buffer);
        ws1.emitMessage(JSON.stringify({ type: "replay_end" }));
        ws1.emitMessage(JSON.stringify({ type: "ready", terminalId: "term_ext_1", stageRunId: "run_1" }));
      });
      expect(term1.resets).toBe(1);
      expect(term1.writes.length).toBe(1);
      expect(new TextDecoder().decode(term1.writes[0])).toBe("hello replay\r\n");
      expect(ws1.sent.some((s) => JSON.parse(s).type === "resize" && JSON.parse(s).intent === "claim")).toBe(true);

      // v1.1 #6 Esc focus guard: Esc inside terminal viewport does NOT close overlay AND does NOT reach global window bubble Esc handler!
      const helperTextarea = term1.textarea!;
      helperTextarea.focus();
      const escInTerm = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      act(() => {
        helperTextarea.dispatchEvent(escInTerm);
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(globalEscSpy).not.toHaveBeenCalled();
      expect(escInTerm.defaultPrevented).toBe(false);

      // Mobile 6-key aux bar: sticky Ctrl transforms next 'l' to \x0c
      const ctrlBtn = findButton(host, "Ctrl")!;
      const allAuxButtons = [...host.querySelectorAll<HTMLButtonElement>(".ws-term-aux-key")];
      expect(allAuxButtons.map((b) => b.textContent?.trim())).toEqual(["Esc", "Tab", "Ctrl", "Ctrl+C", "↑", "↓"]);
      act(() => { ctrlBtn.click(); });
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("true");
      act(() => { term1.emitData("l"); });
      expect(ws1.sent.some((s) => JSON.parse(s).type === "input" && JSON.parse(s).data === "\x0c")).toBe(true);
      expect(ctrlBtn.getAttribute("aria-pressed")).toBe("false");

      // Create new Folio terminal -> closes ws1 with 1000 (does NOT delete extTerm), opens ws2
      const newBtn = findButton(host, "新建终端")!;
      act(() => { newBtn.click(); });
      await waitForReady(() => {
        expect(termApiMocks.createWorkspaceTerminal).toHaveBeenCalledTimes(1);
        expect(ws1.closedWith).toBe(1000);
        expect(MockWebSocket.instances.length).toBe(2);
      });
      expect(ws1.closedWith).toBe(1000);
      expect(termApiMocks.deleteWorkspaceTerminal).not.toHaveBeenCalled();
      expect(MockWebSocket.instances.length).toBe(2);

      // Click close on external terminal -> shows inline confirm first, does NOT call DELETE yet
      const closeExtBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭终端 External"]')!;
      act(() => { closeExtBtn.click(); });
      expect(host.textContent).toContain("不是由 Folio 新建的外部终端");
      expect(termApiMocks.deleteWorkspaceTerminal).not.toHaveBeenCalled();

      // Confirm kill -> calls DELETE
      const confirmBtn = findButton(host, "确认终止")!;
      act(() => { confirmBtn.click(); });
      await waitForReady(() => {
        expect(termApiMocks.deleteWorkspaceTerminal).toHaveBeenCalledWith("tsk_1", "term_ext_1", { expectedRunId: "run_1" });
        expect(host.querySelector<HTMLButtonElement>('button[aria-label="关闭终端 External"]')).toBeNull();
      });

      // Click close on Folio-owned terminal -> calls DELETE immediately without confirmation banner
      termApiMocks.deleteWorkspaceTerminal.mockResolvedValueOnce({ ok: true, terminalId: folioTerm.id });
      const closeFolioBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭终端 shell-2"]')!;
      act(() => { closeFolioBtn.click(); });
      await waitForReady(() => {
        expect(termApiMocks.deleteWorkspaceTerminal).toHaveBeenCalledWith("tsk_1", "term_folio_2", { expectedRunId: "run_1" });
        expect(host.querySelector<HTMLButtonElement>('button[aria-label="关闭终端 shell-2"]')).toBeNull();
      });

      // Esc outside terminal viewport (on overlay header) DOES close overlay
      const closeHeaderBtn = findButton(host, "关闭")!;
      closeHeaderBtn.focus();
      act(() => {
        closeHeaderBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", onGlobalKeyDown);
    }
  });

  it("splits UTF-8 CJK/emoji paste safely under 8 KiB chunks and rejects > 1 MiB (v1.1 #1)", () => {
    const cjkAndEmoji = "中文测试🚀".repeat(2000); // ~32 KB UTF-8
    const result = splitInputIntoUtf8Chunks(cjkAndEmoji);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.chunks.length).toBeGreaterThan(3);
      for (const chunk of result.chunks) {
        expect(new TextEncoder().encode(chunk).byteLength).toBeLessThanOrEqual(8192);
      }
      expect(result.chunks.join("")).toBe(cjkAndEmoji);
    }

    const oversized = "a".repeat(1024 * 1024 + 1);
    const rejected = splitInputIntoUtf8Chunks(oversized);
    expect(rejected).toMatchObject({ ok: false, reason: "too_large" });

    expect(applyStickyCtrl("c")).toBe("\x03");
    expect(applyStickyCtrl("C")).toBe("\x03");
    expect(applyStickyCtrl("中文")).toBeNull();
  });

  it("derives valid hex xterm ITheme dynamically from CSS tokens across light and dark polarities", () => {
    const rootEl = document.documentElement;
    rootEl.setAttribute("data-style", "atelier");
    rootEl.setAttribute("data-theme", "light");
    const light = resolveTerminalTheme(rootEl);
    expect(light.background).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light.foreground).toMatch(/^#[0-9a-f]{6}$/i);
    expect(light.cursor).toMatch(/^#[0-9a-f]{6}$/i);

    rootEl.setAttribute("data-theme", "dark");
    const dark = resolveTerminalTheme(rootEl);
    expect(dark.background).toMatch(/^#[0-9a-f]{6}$/i);
    expect(dark.background).not.toBe(light.background);
  });

  it("derives distinct classic indigo xterm themes for light and dark tokens", () => {
    const palette = readAppearancePalette();
    expect(palette).toHaveProperty("classic");
    const classicPalette = (palette as Record<string, Record<"light" | "dark", Record<string, string>>>).classic!;
    const rootEl = document.documentElement;
    const applyTokens = (polarity: "light" | "dark") => {
      rootEl.setAttribute("data-style", "classic");
      rootEl.setAttribute("data-theme", polarity);
      for (const [token, value] of Object.entries(classicPalette[polarity])) {
        rootEl.style.setProperty(token, value);
      }
    };
    try {
      applyTokens("light");
      const light = resolveTerminalTheme(rootEl);
      expect(light.background).toBe("#ffffff");
      expect(light.foreground).toMatch(/^#[0-9a-f]{6}$/i);
      expect(light.cursor).toMatch(/^#[0-9a-f]{6}$/i);

      applyTokens("dark");
      const dark = resolveTerminalTheme(rootEl);
      expect(dark.background).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark.background).not.toBe(light.background);
      expect(dark.cursor).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark.cursor).not.toBe(light.cursor);

      // Without computed CSS variables, fallbacks stay aligned with classic light and dark tokens.
      for (const token of Object.keys(classicPalette.light)) {
        rootEl.style.removeProperty(token);
      }
      rootEl.setAttribute("data-theme", "light");
      const fallbackLight = resolveTerminalTheme(rootEl);
      expect(fallbackLight.background).toBe(light.background);
      expect(fallbackLight.cursor).toBe(light.cursor);

      rootEl.setAttribute("data-theme", "dark");
      const fallbackDark = resolveTerminalTheme(rootEl);
      expect(fallbackDark.background).toBe(dark.background);
      expect(fallbackDark.cursor).toBe(dark.cursor);
    } finally {
      for (const token of Object.keys(classicPalette.light)) {
        rootEl.style.removeProperty(token);
      }
    }
  });
});
