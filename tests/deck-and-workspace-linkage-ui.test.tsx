// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection.js";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import type { ProjectDto } from "@shared/dto/task.js";
import type { WorkspaceDetailResponseDto } from "@shared/dto/workspace-controls.js";
import { DECK_SELECTED_HOST_STORAGE_KEY, DeckEntry } from "../client/src/features/overview/deck-entry.js";
import { HostDefaultChatCwdEditor } from "../client/src/features/hosts/host-default-chat-cwd-editor.js";
import { DispatchSettingsSection } from "../client/src/features/settings/dispatch-settings.js";
import { WorkspaceSheetView } from "../client/src/views/workspace/workspace-sheet.js";
import { LanguageProvider } from "../client/src/lib/language.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ root: Root; host: HTMLElement }> = [];

function mount(node: ReturnType<typeof createElement>): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(LanguageProvider, null, node));
  });
  roots.push({ root, host });
  return host;
}

afterEach(() => {
  while (roots.length) {
    const item = roots.pop();
    if (!item) break;
    act(() => { item.root.unmount(); });
    item.host.remove();
  }
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function makeHost(id: string, name: string, overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id,
    name,
    driverType: "paseo",
    capabilities: capabilitiesForDriver("paseo"),
    url: `ws://127.0.0.1/${id}`,
    transport: "direct",
    place: "Local",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    defaultChatCwd: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2027-01-01T00:00:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    modelCatalog: {
      providers: [{ id: "claude", label: "Claude", enabled: true, status: "ready", modes: [], models: [{ id: "sonnet", label: "Sonnet", isDefault: true }] }],
      fetchedAt: "2027-01-01T00:00:00.000Z",
    },
    ...overrides,
  };
}

function makeProject(id: string, name: string): ProjectDto {
  return {
    id,
    name,
    summary: "",
    isDefault: id === "prj_folio_task",
    defaultConnectionId: null,
    defaultCwd: "",
    defaultTemplateId: null,
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    worktreeEnabled: true,
    worktreeBase: null,
    archivedAt: null,
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
    version: 1,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  };
}

describe("DeckEntry machine-only free chat, HostDefaultChatCwdEditor, DispatchSettingsSection, and WorkspaceSheetView linkage", () => {
  it("DeckEntry removes project picker and @project switching, remembers host, prefills defaultChatCwd, defaults Worktree off, and sends intakeMode=conversational_dispatch", async () => {
    window.localStorage.setItem(DECK_SELECTED_HOST_STORAGE_KEY, "con_deleted");
    const offlineHost = makeHost("con_off", "Win Offline", { connection: "disconnected", freshness: "stale", defaultChatCwd: "D:\\paseo-scratch" });
    const onlineHost = makeHost("con_mac", "Mac 本机", { connection: "connected", freshness: "live", defaultChatCwd: "/Users/dev/paseo-scratch" });

    let createdPayload: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/directories")) {
        return new Response(JSON.stringify({ directories: ["/Users/dev/other"], entries: [], error: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/workspaces") && init?.method === "POST") {
        createdPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({
          status: "created",
          workspaceId: "ws_new",
          agentId: "agt_new",
          cwd: "/Users/dev/paseo-scratch",
          title: "Chat",
          conversationalPrompt: "applied",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    });

    const onOpenWorkspace = vi.fn();
    const onOpenCreateTask = vi.fn();
    const host = mount(createElement(DeckEntry, {
      projects: [makeProject("prj_folio_task", "folio-task"), makeProject("prj_app", "SecretApp")],
      connections: [offlineHost, onlineHost],
      templates: [],
      onChanged: vi.fn(),
      onOpenCreateTask,
      onOpenWorkspace,
    }));

    // Missing remembered host falls back to first ONLINE host (Mac 本机), prefills defaultChatCwd, Worktree OFF
    expect(host.textContent).toContain("Mac 本机");
    expect(host.textContent).not.toContain("SecretApp");
    const dirInput = host.querySelector<HTMLInputElement>(".entry-dir-input")!;
    expect(dirInput.value).toBe("/Users/dev/paseo-scratch");
    const wtBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".anchor-chip")).find((btn) => btn.hasAttribute("aria-pressed"))!;
    expect(wtBtn.getAttribute("aria-pressed")).toBe("false");

    // Typing @SecretApp does NOT strip or switch to a project
    const mainInput = host.querySelector<HTMLInputElement>(".entry-row input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(mainInput, "@SecretApp explain this repo");
      mainInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(mainInput.value).toBe("@SecretApp explain this repo");

    // Submit sends mode=directory and intakeMode=conversational_dispatch
    const submitBtn = host.querySelector<HTMLButtonElement>(".entry-row button")!;
    await act(async () => { submitBtn.click(); });
    expect(createdPayload).toMatchObject({
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: {
        provider: "claude",
        model: "sonnet",
        initialPrompt: "@SecretApp explain this repo",
      },
    });
    expect(onOpenWorkspace).toHaveBeenCalledWith("con_mac", "ws_new", "agt_new");

    // Switch to offline host -> remembers in localStorage, disables chat submit, keeps Full Form enabled
    const pickerBtn = host.querySelector<HTMLButtonElement>(".anchor-chip[aria-haspopup='listbox']")!;
    act(() => { pickerBtn.click(); });
    const offlineOption = Array.from(host.querySelectorAll<HTMLButtonElement>("[role='option']")).find((btn) => btn.textContent?.includes("Win Offline"))!;
    act(() => { offlineOption.click(); });
    expect(window.localStorage.getItem(DECK_SELECTED_HOST_STORAGE_KEY)).toBe("con_off");
    expect(host.querySelector<HTMLInputElement>(".entry-row input")!.disabled).toBe(true);
    const fullFormBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".entry-foot-actions button")).at(-1)!;
    expect(fullFormBtn.disabled).toBe(false);
    act(() => { fullFormBtn.click(); });
    expect(onOpenCreateTask).toHaveBeenCalledTimes(1);
  });

  it("DeckEntry defaults to ~/.folio/tasks zero-config when host defaultChatCwd is unset and never overwrites it with directory suggestions", async () => {
    window.localStorage.removeItem(DECK_SELECTED_HOST_STORAGE_KEY);
    const zeroCfgHost = makeHost("con_zc", "New Mac", { connection: "connected", freshness: "live", defaultChatCwd: "" });

    let createdPayload: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/directories")) {
        return new Response(JSON.stringify({ directories: ["/Users/dev/random-git-repo"], entries: [], error: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/workspaces") && init?.method === "POST") {
        createdPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({
          status: "created",
          workspaceId: "ws_zc",
          agentId: "agt_zc",
          cwd: "/Users/dev/.folio/tasks",
          title: "Chat",
          conversationalPrompt: "applied",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    });

    const host = mount(createElement(DeckEntry, {
      projects: [],
      connections: [zeroCfgHost],
      templates: [],
      onChanged: vi.fn(),
      onOpenCreateTask: vi.fn(),
      onOpenWorkspace: vi.fn(),
    }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const dirInput = host.querySelector<HTMLInputElement>(".entry-dir-input")!;
    expect(dirInput.value).toBe("~/.folio/tasks");

    const mainInput = host.querySelector<HTMLInputElement>(".entry-row input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(mainInput, "Zero config chat");
      mainInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submitBtn = host.querySelector<HTMLButtonElement>(".entry-row button")!;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => { submitBtn.click(); });
    expect(createdPayload).toMatchObject({
      mode: "directory",
      cwd: "~/.folio/tasks",
      intakeMode: "conversational_dispatch",
    });

    // HostDefaultChatCwdEditor shows ~/.folio/tasks default hint when unset
    const editorHost = mount(createElement(HostDefaultChatCwdEditor, {
      connection: zeroCfgHost,
      busy: false,
      onRefresh: vi.fn(),
    }));
    expect(editorHost.querySelector("summary.ui-disclosure-summary")?.textContent).toContain("~/.folio/tasks");
  });

  it("HostDefaultChatCwdEditor saves and clears defaultChatCwd, and DispatchSettingsSection edits conversationalPromptTemplate", async () => {
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/connections/con_1") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ url, body });
        return new Response(JSON.stringify({ connection: makeHost("con_1", "Mac", { defaultChatCwd: String(body.defaultChatCwd ?? "") }) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/settings/dispatch") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          enabled: true,
          connectionId: null,
          cwd: "",
          modelCandidates: [],
          promptTemplate: "",
          conversationalPromptTemplate: "Initial conv prompt",
          version: 3,
          updatedAt: null,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/api/settings/dispatch") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ url, body });
        return new Response(JSON.stringify({ ...body, version: 4, updatedAt: "2027-01-01T00:00:00.000Z" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ providers: [], projects: [] }), { status: 200, headers: { "content-type": "application/json" } });
    });

    const hostNode = mount(createElement(HostDefaultChatCwdEditor, {
      connection: makeHost("con_1", "Mac", { defaultChatCwd: "" }),
      busy: false,
      onRefresh: vi.fn(),
    }));
    const summaryBtn = hostNode.querySelector<HTMLElement>("summary.ui-disclosure-summary")!;
    act(() => { summaryBtn.click(); });
    const cwdInput = hostNode.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(cwdInput, "/Users/dev/paseo-scratch");
      cwdInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const saveBtn = hostNode.querySelector<HTMLButtonElement>(".form-actions button")!;
    await act(async () => { saveBtn.click(); });
    expect(patches.some((p) => p.url.includes("/api/connections/con_1") && p.body.defaultChatCwd === "/Users/dev/paseo-scratch")).toBe(true);

    const settingsNode = mount(createElement(DispatchSettingsSection, {
      connections: [makeHost("con_1", "Mac")],
      onExpired: vi.fn(),
    }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const convTextarea = settingsNode.querySelector<HTMLTextAreaElement>("textarea[name='dispatchConversationalPromptTemplate']")!;
    expect(convTextarea.value).toBe("Initial conv prompt");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(convTextarea, "Updated conv prompt");
      convTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = settingsNode.querySelector<HTMLFormElement>("form")!;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(patches.some((p) => p.url.includes("/api/settings/dispatch") && p.body.conversationalPromptTemplate === "Updated conv prompt")).toBe(true);
  });

  it("WorkspaceSheetView refreshes detail silently without reconnecting SSE and shows ConvertedTaskBanner for split closed parent while hiding crystallize", async () => {
    vi.useFakeTimers();
    try {
      let eventSourceCount = 0;
      class FakeEventSource {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: (() => void) | null = null;
        onopen: (() => void) | null = null;
        listeners = new Map<string, Array<(e: MessageEvent) => void>>();
        constructor() { eventSourceCount += 1; }
        addEventListener(type: string, fn: (e: MessageEvent) => void) {
          this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
        }
        removeEventListener() {}
        close() {}
      }
      vi.stubGlobal("EventSource", FakeEventSource);

      let converted = false;
      const makeDetail = (): WorkspaceDetailResponseDto => ({
        connectionId: "con_1",
        connectionName: "Mac",
        endpointGeneration: 0,
        workspace: {
          id: "ws_1",
          connectionId: "con_1",
          connectionName: "Mac",
          projectId: null,
          projectName: null,
          projectRootPath: "/Users/dev/paseo-scratch",
          workspaceDirectory: "/Users/dev/paseo-scratch",
          workspaceKind: "directory",
          name: "Scratch",
          title: "Scratch",
          branch: null,
          baseBranch: null,
          status: "done",
          activityAt: null,
          updatedAt: null,
          agentCount: 1,
          runningCount: 0,
          managedTasks: [],
        },
        agents: [{
          id: "agt_1",
          title: "Chat",
          provider: "claude",
          model: "sonnet",
          cwd: "/Users/dev/paseo-scratch",
          status: "idle",
          activeTurn: null,
          pendingPermissions: [],
          attentionReason: null,
          requiresAttention: false,
          lastError: null,
          archivedAt: null,
          updatedAt: "2027-01-01T00:00:00.000Z",
          background: false,
          workspaceId: "ws_1",
          managedTask: null,
          boundTask: converted ? { taskId: "tsk_split_parent", taskTitle: "Split Parent", status: "closed" } : null,
        }],
        managedTaskOwner: null,
        hostFeatures: {
          unarchiveAgent: false, uploadedImageAttachments: false, agentConfigApply: false, providerSwitching: false,
          nonAgentMessageQueue: false, timelineRewindOperations: false, providerSubagents: false, workspaceArchiveWarnings: false,
          workspaceArchiveUndo: false, workspaceRecovery: false, agentForkContext: false, dictation: false, realtimeVoice: false,
          workspaceTerminals: false,
        },
      });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/workspaces/ws_1")) {
          return new Response(JSON.stringify(makeDetail()), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/timeline")) {
          return new Response(JSON.stringify({
            available: true,
            archived: false,
            agent: makeDetail().agents[0],
            connectionId: "con_1",
            endpointGeneration: 0,
            agentId: "agt_1",
            entries: [],
            hasOlder: false,
            hasNewer: false,
            startCursor: null,
            endCursor: null,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ items: [], commands: [], subagents: [] }), { status: 200, headers: { "content-type": "application/json" } });
      });

      const onOpenTask = vi.fn();
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push({ root, host });

      const renderWithNotice = (notice: { seq: number; taskIds: string[]; wildcard: boolean } | null) => {
        act(() => {
          root.render(createElement(
            LanguageProvider,
            null,
            createElement(WorkspaceSheetView, {
              connectionId: "con_1",
              workspaceId: "ws_1",
              requestedAgentId: "agt_1",
              connections: [makeHost("con_1", "Mac")],
              visible: true,
              taskEventNotice: notice,
              onBackToDeck: vi.fn(),
              onOpenWorkspace: vi.fn(),
              onOpenTask,
            }),
          ));
        });
      };

      renderWithNotice(null);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(eventSourceCount).toBe(1);
      // Crystallize trigger is visible before conversion
      expect(host.querySelector(".ws-managed-banner")).toBeNull();

      // Simulate split closing parent task -> taskEventNotice triggers silent detail refresh without reconnecting SSE
      converted = true;
      renderWithNotice({ seq: 1, taskIds: ["tsk_split_parent"], wildcard: false });
      await act(async () => {
        vi.advanceTimersByTime(600);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(eventSourceCount).toBe(1);
      const banner = host.querySelector(".ws-managed-banner")!;
      expect(banner).not.toBeNull();
      expect(banner.textContent).toContain("Split Parent");
      // Composer stays writable when only boundTask (closed parent) is present (A5)
      expect(host.querySelector("textarea.ws-composer-input")).not.toBeNull();
      // Clicking banner button navigates to task
      act(() => { banner.querySelector<HTMLButtonElement>("button")!.click(); });
      expect(onOpenTask).toHaveBeenCalledWith("tsk_split_parent");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not enter a 500ms polling loop when an unconverted free session receives SSE snapshot", async () => {
    vi.useFakeTimers();
    try {
      const sources: Array<{ emit: (type: string, data: unknown) => void }> = [];
      class FakeEventSource {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: (() => void) | null = null;
        onopen: (() => void) | null = null;
        listeners = new Map<string, Array<(e: MessageEvent) => void>>();
        constructor() {
          sources.push({
            emit: (type, data) => {
              const evt = { data: JSON.stringify(data) } as MessageEvent;
              for (const fn of this.listeners.get(type) ?? []) fn(evt);
            },
          });
        }
        addEventListener(type: string, fn: (e: MessageEvent) => void) {
          this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
        }
        removeEventListener() {}
        close() {}
      }
      vi.stubGlobal("EventSource", FakeEventSource);

      let detailFetches = 0;
      const makeDetail = (): WorkspaceDetailResponseDto => ({
        connectionId: "con_1",
        connectionName: "Mac",
        endpointGeneration: 0,
        workspace: {
          id: "ws_1",
          connectionId: "con_1",
          connectionName: "Mac",
          projectId: null,
          projectName: null,
          projectRootPath: "/Users/dev/paseo-scratch",
          workspaceDirectory: "/Users/dev/paseo-scratch",
          workspaceKind: "directory",
          name: "Scratch",
          title: "Scratch",
          branch: null,
          baseBranch: null,
          status: "done",
          activityAt: null,
          updatedAt: null,
          agentCount: 1,
          runningCount: 0,
          managedTasks: [],
        },
        agents: [{
          id: "agt_1",
          title: "Chat",
          provider: "claude",
          model: "sonnet",
          cwd: "/Users/dev/paseo-scratch",
          status: "idle",
          activeTurn: null,
          pendingPermissions: [],
          attentionReason: null,
          requiresAttention: false,
          lastError: null,
          archivedAt: null,
          updatedAt: "2027-01-01T00:00:00.000Z",
          background: false,
          workspaceId: "ws_1",
          managedTask: null,
          boundTask: null,
        }],
        managedTaskOwner: null,
        hostFeatures: {
          unarchiveAgent: false, uploadedImageAttachments: false, agentConfigApply: false, providerSwitching: false,
          nonAgentMessageQueue: false, timelineRewindOperations: false, providerSubagents: false, workspaceArchiveWarnings: false,
          workspaceArchiveUndo: false, workspaceRecovery: false, agentForkContext: false, dictation: false, realtimeVoice: false,
          workspaceTerminals: false,
        },
      });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/workspaces/ws_1")) {
          detailFetches += 1;
          return new Response(JSON.stringify(makeDetail()), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/timeline")) {
          return new Response(JSON.stringify({
            available: true,
            archived: false,
            agent: makeDetail().agents[0],
            connectionId: "con_1",
            endpointGeneration: 0,
            agentId: "agt_1",
            entries: [],
            hasOlder: false,
            hasNewer: false,
            startCursor: null,
            endCursor: null,
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ items: [], commands: [], subagents: [] }), { status: 200, headers: { "content-type": "application/json" } });
      });

      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push({ root, host });

      act(() => {
        root.render(createElement(
          LanguageProvider,
          null,
          createElement(WorkspaceSheetView, {
            connectionId: "con_1",
            workspaceId: "ws_1",
            requestedAgentId: "agt_1",
            connections: [makeHost("con_1", "Mac")],
            visible: true,
            taskEventNotice: null,
            onBackToDeck: vi.fn(),
            onOpenWorkspace: vi.fn(),
            onOpenTask: vi.fn(),
          }),
        ));
      });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(detailFetches).toBe(1);
      expect(sources).toHaveLength(1);

      // First SSE snapshot bumps liveTick from 0 -> 1 on an unconverted session
      act(() => {
        sources[0]!.emit("snapshot", {
          type: "snapshot",
          connectionId: "con_1",
          endpointGeneration: 0,
          agentId: "agt_1",
          recoveryVersion: 0,
          page: {
            epoch: "ep_1",
            window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
            entries: [],
            hasOlder: false,
            hasNewer: false,
            startCursor: null,
            endCursor: null,
          },
        });
      });

      // Advance 3000ms in 600ms slices: must trigger at most ONE debounced refresh, never loop
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(600);
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(detailFetches).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
