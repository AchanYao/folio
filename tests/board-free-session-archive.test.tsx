// @vitest-environment happy-dom
import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Board, type BoardStartResult } from "../client/src/views/board.js";
import type { BoardArchiveResult } from "../client/src/features/board/use-free-session-archive.js";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { sampleAgent } from "./helpers.js";

let view: Root | null = null;

afterEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
  return host;
}

function project(partial: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    summary: "", defaultTemplateId: null, defaultConnectionId: "con_a", defaultCwd: "/repo",
    defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, worktreeEnabled: false, worktreeBase: null, isDefault: false, version: 0,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
    ...partial,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({
      id: "free-idle", title: "空闲会话", provider: "claude", model: "claude-sonnet", cwd: "/repo/app",
      status: "idle", updatedAt: "2026-12-07T10:00:00.000Z", ...patch,
    }),
    snapshot: "live", execution: "idle", label: "空闲", activeStageBinding: null,
    paseoUrl: "https://paseo.example/h/srv_a/agent/free-idle",
    ...extra,
  };
}

function connection(agents: AgentViewDto[], id = "con_a"): ConnectionDto {
  return {
    id, name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, modelCatalog: null,
    agents, ...(id === "con_a" ? {} : {}),
  };
}

function task(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_pkg", projectName: "子包", title: "修栏杆", description: "", status: "backlog",
    priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "阿婵", ownerAgentKey: null, reviewerName: "", nextAction: "先量尺寸",
    acceptanceCriteria: "", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, templateId: null,
    archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: null, currentRunId: null, workflowState: "idle", externalRef: null, externalUrl: "",
    externalSourceId: null, autoRejectCount: 0, maxRejects: 3, rejectLimitPrompt: "", autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null, currentStageName: null, currentStagePosition: null, stageCount: 0, linkCount: 0,
    ...partial,
  };
}

const projects = [
  project({ id: "prj_default", name: "默认项目", isDefault: true, defaultConnectionId: null, defaultCwd: "" }),
  project({ id: "prj_pkg", name: "子包", defaultConnectionId: "con_a", defaultCwd: "/repo" }),
];

const agents: AgentViewDto[] = [
  agent({ id: "free-idle", title: "空闲会话" }),
  agent({ id: "free-fin", title: "回合停止会话", attentionReason: "finished" }, { execution: "finished_turn", paseoUrl: null }),
  agent({ id: "free-run", title: "运行会话", status: "running", activeTurn: { turnId: "t1", startedAt: null } }, { execution: "running" }),
  agent({ id: "free-perm", title: "待权限会话", status: "running", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "允许", description: null }] }, { execution: "permission" }),
  agent({ id: "free-err", title: "报错会话", status: "error" }, { execution: "error" }),
  agent({ id: "free-unknown", title: "未知会话" }, { execution: "unknown" }),
  agent({ id: "free-turn", title: "残留回合会话", activeTurn: { turnId: "t2", startedAt: null } }, { execution: "idle" }),
];

function FreeArchiveHarness({
  initialConnections = [connection(agents)],
  tasks = [],
  onArchive,
  onStartTask,
  onRetry,
  onRetryConnections,
  onOpen,
  mode = "board",
}: {
  initialConnections?: ConnectionDto[];
  tasks?: TaskDto[];
  onArchive: (connectionId: string, agentId: string, title: string) => Promise<BoardArchiveResult>;
  onStartTask?: (taskId: string) => Promise<BoardStartResult>;
  onRetry?: () => void;
  onRetryConnections?: () => void;
  onOpen?: (id: string) => void;
  mode?: "board" | "list";
}) {
  const [connections, setConnections] = useState(initialConnections);
  return createElement(LanguageProvider, null, createElement(Board, {
    tasks,
    projects,
    connections,
    showFreeSessions: true,
    projectId: "",
    status: "",
    onlyWaiting: false,
    onlyFinished: false,
    inboxCount: 0,
    query: "",
    mode,
    activeId: null,
    phase: "ready",
    error: null,
    onProject: () => {},
    onStatus: () => {},
    onOnlyWaiting: () => {},
    onOpenInbox: () => {},
    onMode: () => {},
    onOnlyFinished: () => {},
    onFinishedHistory: () => {},
    onOpen: onOpen ?? (() => {}),
    onClearQuery: () => {},
    onClearFilters: () => {},
    onRetry: onRetry ?? (() => {}),
    onRetryConnections,
    onStartTask,
    onArchiveFreeSession: async (connectionId, agentId, title) => {
      const result = await onArchive(connectionId, agentId, title);
      if (result.ok) {
        setConnections((current) => current.map((item) => item.id !== connectionId
          ? item
          : { ...item, agents: item.agents.map((entry) => entry.id !== agentId ? entry : { ...entry, archivedAt: "2026-03-01T00:00:00.000Z" }) }));
      }
      return result;
    },
  }));
}

function column(status: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`.column[data-status="${status}"]`);
  if (!node) throw new Error(`missing column ${status}`);
  return node;
}

function freeCard(title: string): HTMLElement {
  const node = [...document.querySelectorAll<HTMLElement>(".free-session-card")].find((item) => item.textContent?.includes(title));
  if (!node) throw new Error(`missing free card ${title}`);
  return node;
}

function pointer(type: string, _target: EventTarget, init: PointerEventInit = {}) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 10,
    clientY: 10,
    ...init,
  });
}

async function beginDrag(target: HTMLElement, over: Element | null, options: { pointerType?: string } = {}) {
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => over);
  const pointerType = options.pointerType ?? "mouse";
  await act(async () => {
    target.dispatchEvent(pointer("pointerdown", target, { pointerType, clientX: 10, clientY: 10 }));
  });
  await act(async () => {
    window.dispatchEvent(pointer("pointermove", window, { pointerType, clientX: 48, clientY: 12 }));
  });
}

async function release(pointerType = "mouse") {
  await act(async () => {
    window.dispatchEvent(pointer("pointerup", window, { pointerType, clientX: 48, clientY: 12 }));
  });
}

async function drag(target: HTMLElement, over: Element | null, options: { pointerType?: string; escape?: boolean; release?: boolean } = {}) {
  await beginDrag(target, over, options);
  if (options.escape) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
  }
  if (options.release !== false) await release(options.pointerType);
}

function click(target: Element) {
  const href = target.getAttribute("href");
  if (href) target.removeAttribute("href");
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  if (href) target.setAttribute("href", href);
  return event;
}

const ok: BoardArchiveResult = { ok: true, alreadyArchived: false };

describe("desktop free-session archive drag", () => {
  it("lets only idle awaiting-review cards start a drag, highlights only Finished, and archives with the composite key", async () => {
    const calls: Array<[string, string, string]> = [];
    mount(createElement(FreeArchiveHarness, {
      onArchive: async (connectionId, agentId, title) => {
        calls.push([connectionId, agentId, title]);
        return ok;
      },
    }));

    for (const [title, archivable] of [["空闲会话", true], ["回合停止会话", true], ["运行会话", false], ["待权限会话", false], ["报错会话", false], ["未知会话", false], ["残留回合会话", false]] as const) {
      const card = freeCard(title);
      expect(card.getAttribute("data-archivable"), title).toBe(archivable ? "true" : null);
      expect(card.hasAttribute("draggable"), title).toBe(false);
    }

    await beginDrag(freeCard("空闲会话"), column("finished"));
    expect(freeCard("空闲会话").getAttribute("data-dragging")).toBe("true");
    expect(column("finished").getAttribute("data-drop-target")).toBe("true");
    expect(column("finished").getAttribute("data-drop-active")).toBe("true");
    expect(column("finished").querySelector(".drop-hint")?.textContent).toBe("松开以在 Paseo 归档游离会话");
    for (const status of ["backlog", "in_progress", "blocked", "awaiting_review"]) {
      expect(column(status).getAttribute("data-drop-target"), status).toBeNull();
      expect(column(status).getAttribute("data-drop-active"), status).toBeNull();
      expect(column(status).querySelector(".drop-hint"), status).toBeNull();
    }
    await release();
    expect(calls).toEqual([["con_a", "free-idle", "空闲会话"]]);

    const callsBefore = calls.length;
    await drag(freeCard("回合停止会话"), column("finished"));
    expect(calls.slice(callsBefore)).toEqual([["con_a", "free-fin", "回合停止会话"]]);
    expect(document.querySelector(".board-start-note")?.textContent).toContain("已在 Paseo 归档游离会话「回合停止会话」");
    expect(document.querySelector(".board-start-note")?.getAttribute("role")).toBe("status");
    expect(column("finished").querySelectorAll(".free-session-card")).toHaveLength(0);
    expect(column("finished").querySelectorAll(".task-card")).toHaveLength(0);
    expect(document.querySelectorAll(".free-session-card")).toHaveLength(5);

    for (const title of ["运行会话", "待权限会话", "报错会话", "未知会话", "残留回合会话"]) {
      const card = freeCard(title);
      await beginDrag(card, column("finished"));
      expect(card.getAttribute("data-dragging"), title).toBeNull();
      expect(document.querySelector("[data-drop-target]"), title).toBeNull();
      await release();
    }
    expect(calls).toHaveLength(2);
  });

  it("keeps task start and free archive drag targets isolated", async () => {
    const starts: string[] = [];
    const archives: string[] = [];
    mount(createElement(FreeArchiveHarness, {
      tasks: [task()],
      onStartTask: async (id) => {
        starts.push(id);
        return { ok: true, task: task({ workflowState: "running", status: "in_progress" }) };
      },
      onArchive: async (_connectionId, agentId) => {
        archives.push(agentId);
        return ok;
      },
    }));
    const taskCard = document.querySelector<HTMLButtonElement>('.task-card[data-task-id="tsk_1"]')!;
    await beginDrag(taskCard, column("in_progress"));
    expect(column("in_progress").getAttribute("data-drop-target")).toBe("true");
    expect(column("in_progress").querySelector(".drop-hint")?.textContent).toBe("松开以启动流程");
    expect(column("finished").getAttribute("data-drop-target")).toBeNull();
    await release();
    expect(starts).toEqual(["tsk_1"]);
    expect(archives).toEqual([]);

    await beginDrag(freeCard("空闲会话"), column("in_progress"));
    expect(column("finished").getAttribute("data-drop-target")).toBe("true");
    expect(column("in_progress").getAttribute("data-drop-target")).toBeNull();
    await release();
    expect(archives).toEqual([]);
    expect(starts).toEqual(["tsk_1"]);
  });

  it("shows in-place archiving feedback, blocks duplicate requests, removes the card, and reports idempotent already-archived results", async () => {
    const pending: Array<PromiseWithResolvers<BoardArchiveResult>> = [];
    const calls: string[] = [];
    mount(createElement(FreeArchiveHarness, {
      onArchive: async (connectionId, agentId, title) => {
        calls.push(`${connectionId}:${agentId}:${title}`);
        const gate = Promise.withResolvers<BoardArchiveResult>();
        pending.push(gate);
        return gate.promise;
      },
    }));
    const card = freeCard("空闲会话");
    expect(card.tagName).toBe("A");
    await drag(card, column("finished"));
    expect(calls).toEqual(["con_a:free-idle:空闲会话"]);
    const archivingCard = freeCard("空闲会话");
    expect(archivingCard.getAttribute("data-archiving")).toBe("true");
    expect(archivingCard.getAttribute("aria-busy")).toBe("true");
    expect(archivingCard.children).toHaveLength(3);
    expect(archivingCard.querySelectorAll(".chip")).toHaveLength(2);
    expect(archivingCard.querySelectorAll(".chip")[1]?.textContent).toBe("归档中…");
    expect(column("finished").querySelectorAll(".free-session-card")).toHaveLength(0);

    await drag(freeCard("空闲会话"), column("finished"));
    expect(calls).toHaveLength(1);

    await act(async () => {
      pending[0]!.resolve(ok);
      await pending[0]!.promise;
    });
    expect(document.querySelectorAll(".free-session-card")).toHaveLength(6);
    expect([...document.querySelectorAll(".free-session-card")].some((item) => item.textContent?.includes("空闲会话"))).toBe(false);
    expect(document.querySelector(".board-start-note")?.textContent).toContain("已在 Paseo 归档游离会话「空闲会话」，需要时可在 Paseo 恢复。");

    await drag(freeCard("回合停止会话"), column("finished"));
    expect(calls).toHaveLength(2);
    await act(async () => {
      pending[1]!.resolve({ ok: true, alreadyArchived: true });
      await pending[1]!.promise;
    });
    expect(document.querySelector(".board-start-note")?.textContent).toContain("游离会话「回合停止会话」此前已在 Paseo 归档，已同步移除。");
  });

  it("reports server errors and refresh failures without retrying automatically", async () => {
    const calls: string[] = [];
    const retries: number[] = [];
    const connectionRetries: number[] = [];
    let response: BoardArchiveResult = {
      ok: false, status: 409, code: "session_not_archivable", refreshFailed: false,
      message: { "zh-CN": "只有空闲等待的会话可以归档。", en: "Only idle sessions can be archived." },
    };
    mount(createElement(FreeArchiveHarness, {
      onRetry: () => retries.push(1),
      onRetryConnections: () => connectionRetries.push(1),
      onArchive: async (_connectionId, agentId) => {
        calls.push(agentId);
        return response;
      },
    }));
    await drag(freeCard("空闲会话"), column("finished"));
    expect(calls).toEqual(["free-idle"]);
    const note = document.querySelector(".board-start-note");
    expect(note?.getAttribute("role")).toBe("alert");
    expect(note?.textContent).toContain("只有空闲等待的会话可以归档。");
    expect(note?.textContent).not.toContain("看板刷新失败。");
    expect(freeCard("空闲会话").getAttribute("data-archiving")).toBeNull();

    response = {
      ok: false, status: 409, code: "session_not_archivable", refreshFailed: true,
      message: { "zh-CN": "只有空闲等待的会话可以归档。", en: "Only idle sessions can be archived." },
    };
    await drag(freeCard("空闲会话"), column("finished"));
    expect(calls).toEqual(["free-idle", "free-idle"]);
    expect(document.querySelector(".board-start-note")?.textContent).toContain("看板刷新失败。");
    const retry = [...document.querySelectorAll<HTMLButtonElement>(".board-start-note button")].find((button) => button.textContent === "重试");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(connectionRetries).toEqual([1]);
    expect(retries).toEqual([]);

    response = { ok: false, status: 401, code: "unauthorized", message: { "zh-CN": "请重新登录。", en: "Sign in again." } };
    await drag(freeCard("空闲会话"), column("finished"));
    expect(document.querySelector(".board-start-note")).toBeNull();
    expect(calls).toHaveLength(3);
  });

  it("resets on cancel or other columns and swallows the release click without breaking normal clicks or keyboard activation", async () => {
    const calls: string[] = [];
    mount(createElement(FreeArchiveHarness, {
      onArchive: async (_connectionId, agentId) => {
        calls.push(agentId);
        return ok;
      },
    }));
    const card = () => freeCard("空闲会话") as HTMLAnchorElement;

    await drag(card(), column("blocked"));
    expect(document.querySelector("[data-drop-target]")).toBeNull();
    expect(document.querySelector("[data-drop-active]")).toBeNull();
    expect(document.querySelector(".drop-hint")).toBeNull();
    expect(card().hasAttribute("data-dragging")).toBe(false);
    expect(calls).toEqual([]);
    let cancelledClick!: MouseEvent;
    act(() => { cancelledClick = click(card()); });
    expect(cancelledClick.defaultPrevented).toBe(true);
    await act(async () => {
      card().dispatchEvent(pointer("pointerdown", card()));
      card().dispatchEvent(pointer("pointerup", card()));
    });
    let normalClick!: MouseEvent;
    act(() => { normalClick = click(card()); });
    expect(normalClick.defaultPrevented).toBe(false);

    await drag(card(), document.body);
    expect(calls).toEqual([]);
    expect(document.querySelector("[data-drop-target]")).toBeNull();

    await drag(card(), column("finished"), { escape: true });
    expect(calls).toEqual([]);
    let escapeClick!: MouseEvent;
    act(() => { escapeClick = click(card()); });
    expect(escapeClick.defaultPrevented).toBe(true);
    await act(async () => {
      card().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    let keyboardClick!: MouseEvent;
    act(() => { keyboardClick = click(card()); });
    expect(keyboardClick.defaultPrevented).toBe(false);

    await drag(card(), column("in_progress"));
    expect(calls).toEqual([]);
  });

  it("prevents native anchor dragging only for archivable cards", async () => {
    mount(createElement(FreeArchiveHarness, { onArchive: async () => ok }));
    const idle = freeCard("空闲会话");
    expect(idle.tagName).toBe("A");
    const archivableDrag = new Event("dragstart", { bubbles: true, cancelable: true });
    idle.dispatchEvent(archivableDrag);
    expect(archivableDrag.defaultPrevented).toBe(true);

    const running = freeCard("运行会话");
    expect(running.tagName).toBe("A");
    const busyDrag = new Event("dragstart", { bubbles: true, cancelable: true });
    running.dispatchEvent(busyDrag);
    expect(busyDrag.defaultPrevented).toBe(false);
    expect(document.querySelectorAll(".free-session-card").length).toBeGreaterThan(0);
    for (const card of document.querySelectorAll(".free-session-card")) expect(card.hasAttribute("draggable")).toBe(false);
  });

  it("disables narrow mouse drag and list view while touch drag lifts after a long press", async () => {
    const calls: string[] = [];
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 768 });
    const host = mount(createElement(FreeArchiveHarness, {
      onArchive: async (_connectionId, agentId) => {
        calls.push(agentId);
        return ok;
      },
    }));
    const idle = freeCard("空闲会话");
    const narrowDown = pointer("pointerdown", idle, { clientX: 10, clientY: 10 });
    await act(async () => {
      idle.dispatchEvent(narrowDown);
    });
    expect(narrowDown.defaultPrevented).toBe(false);
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", window, { clientX: 48, clientY: 12 }));
    });
    expect(document.querySelector("[data-drop-target]")).toBeNull();
    await release();

    // Touch works on narrow/tablet widths after hold-to-lift, without fighting board scroll.
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => column("finished"));
    const idleCard = freeCard("空闲会话");
    await act(async () => {
      idleCard.dispatchEvent(pointer("pointerdown", idleCard, { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    expect(idleCard.getAttribute("data-dragging")).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 390));
    });
    expect(freeCard("空闲会话").getAttribute("data-dragging")).toBe("true");
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(column("finished").getAttribute("data-drop-target")).toBe("true");
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(calls).toEqual([]);
    const confirmTouch = [...document.querySelectorAll<HTMLButtonElement>(".dialog-content button")].find((btn) => btn.textContent === "确认归档");
    expect(confirmTouch).toBeTruthy();
    await act(async () => confirmTouch!.click());
    expect(calls).toEqual(["free-idle"]);
    calls.length = 0;

    view?.unmount();
    view = null;
    document.body.replaceChildren();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const listHost = document.createElement("div");
    document.body.appendChild(listHost);
    view = createRoot(listHost);
    await act(async () => {
      view?.render(createElement(FreeArchiveHarness, {
        mode: "list",
        onArchive: async (_connectionId, agentId) => {
          calls.push(agentId);
          return ok;
        },
      }));
    });
    expect(listHost.querySelectorAll(".free-session-card")).toHaveLength(0);
    expect(listHost.querySelectorAll(".free-session-row").length).toBeGreaterThan(0);
    expect(calls).toEqual([]);
    void host;
  });

  it("keeps native scroll before a long press and suppresses touch scrolling once the card is lifted", async () => {
    const calls: string[] = [];
    let resolveArchive!: (value: BoardArchiveResult) => void;
    const archivePending = new Promise<BoardArchiveResult>((resolve) => { resolveArchive = resolve; });
    mount(createElement(FreeArchiveHarness, {
      onArchive: async (_connectionId, agentId) => {
        calls.push(agentId);
        return archivePending;
      },
    }));
    const card = freeCard("空闲会话");
    await act(async () => {
      card.dispatchEvent(pointer("pointerdown", card, { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    // Moving before the hold threshold cancels the drag and leaves the gesture to the board scroller.
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", window, { pointerType: "touch", clientX: 10, clientY: 60 }));
    });
    const earlyScroll = new Event("touchmove", { bubbles: true, cancelable: true });
    window.dispatchEvent(earlyScroll);
    expect(earlyScroll.defaultPrevented).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 390));
    });
    expect(freeCard("空闲会话").getAttribute("data-dragging")).toBeNull();
    expect(document.querySelector("[data-drop-target]")).toBeNull();
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", window, { pointerType: "touch", clientX: 10, clientY: 60 }));
    });
    expect(calls).toEqual([]);

    // A quick tap still acts like a normal link without arming or suppressing click.
    await act(async () => {
      card.dispatchEvent(pointer("pointerdown", card, { pointerType: "touch", clientX: 10, clientY: 10 }));
      window.dispatchEvent(pointer("pointerup", window, { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    let tapClick!: MouseEvent;
    act(() => { tapClick = click(card); });
    expect(tapClick.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);

    // Holding arms the drag: context menu is suppressed, touchmove is prevented, and drop targets update.
    await act(async () => {
      card.dispatchEvent(pointer("pointerdown", card, { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    card.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 390));
    });
    const heldCard = freeCard("空闲会话");
    expect(heldCard.getAttribute("data-dragging")).toBe("true");
    const activeScroll = new Event("touchmove", { bubbles: true, cancelable: true });
    window.dispatchEvent(activeScroll);
    expect(activeScroll.defaultPrevented).toBe(true);
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => column("finished"));
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(column("finished").getAttribute("data-drop-active")).toBe("true");
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(calls).toEqual([]);
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>(".dialog-content button")].find((btn) => btn.textContent === "确认归档");
    expect(confirmBtn).toBeTruthy();
    const releaseClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    const liveCard = freeCard("空闲会话");
    const href = liveCard.getAttribute("href");
    liveCard.removeAttribute("href");
    liveCard.dispatchEvent(releaseClick);
    if (href) liveCard.setAttribute("href", href);
    expect(releaseClick.defaultPrevented).toBe(true);
    await act(async () => confirmBtn!.click());
    expect(calls).toEqual(["free-idle"]);
    await act(async () => {
      resolveArchive(ok);
      await archivePending;
    });
  });

  it("treats pointercancel as an abort: no archive, cleared highlights/listeners, and a swallowed release click", async () => {
    const calls: string[] = [];
    mount(createElement(FreeArchiveHarness, {
      onArchive: async (_connectionId, agentId) => {
        calls.push(agentId);
        return ok;
      },
    }));
    const card = freeCard("空闲会话");
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => column("finished"));

    // Cancelling before the hold threshold clears the pending long-press timer.
    await act(async () => {
      card.dispatchEvent(pointer("pointerdown", card, { pointerType: "touch", clientX: 10, clientY: 10 }));
      window.dispatchEvent(pointer("pointercancel", window, { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 390));
    });
    expect(freeCard("空闲会话").getAttribute("data-dragging")).toBeNull();
    expect(document.querySelector("[data-drop-target]")).toBeNull();
    expect(calls).toEqual([]);

    // Cancelling mid-drag over Finished aborts the drop instead of archiving.
    await act(async () => {
      freeCard("空闲会话").dispatchEvent(pointer("pointerdown", freeCard("空闲会话"), { pointerType: "touch", clientX: 10, clientY: 10 }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 390));
    });
    expect(freeCard("空闲会话").getAttribute("data-dragging")).toBe("true");
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(column("finished").getAttribute("data-drop-active")).toBe("true");
    await act(async () => {
      window.dispatchEvent(pointer("pointercancel", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    expect(calls).toEqual([]);
    expect(document.querySelector("[data-drop-target]")).toBeNull();
    expect(document.querySelector("[data-drop-active]")).toBeNull();
    expect(document.querySelector(".free-session-card[data-dragging='true']")).toBeNull();
    expect(document.querySelector(".board")?.getAttribute("data-dragging")).toBeNull();

    // Pointer listeners and the non-passive touchmove guard are removed with the cancelled gesture.
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", window, { pointerType: "touch", clientX: 48, clientY: 12 }));
    });
    const touchScroll = new Event("touchmove", { bubbles: true, cancelable: true });
    window.dispatchEvent(touchScroll);
    expect(touchScroll.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);

    let releaseClick!: MouseEvent;
    act(() => { releaseClick = click(freeCard("空闲会话")); });
    expect(releaseClick.defaultPrevented).toBe(true);
  });
});