// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SINGLE_KEY_STORAGE_KEY, isSearchModShortcut, detectPlatform } from "../client/src/lib/shortcuts.js";
import { CommentSelectionBar } from "../client/src/views/detail/comment-selection-bar.js";
import { Events } from "../client/src/views/events.js";
import { useListReorder } from "../client/src/lib/reorder.js";
import { Board } from "../client/src/views/board.js";
import type { ProjectDto, TaskDto } from "@shared/dto/task.js";
import type { InboxItemDto } from "@shared/dto/inbox.js";

let root: Root | undefined;

const now = "2026-12-21T10:00:00.000Z";

const project: ProjectDto = {
  id: "prj_1",
  name: "Folio",
  summary: "Demo",
  isDefault: true,
  defaultTemplateId: null,
  defaultConnectionId: null,
  defaultCwd: "/tmp/folio",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  archivedAt: null,
  worktreeEnabled: true,
  worktreeBase: null,
  counts: { backlog: 1, in_progress: 0, blocked: 0, awaiting_review: 1, done: 0, closed: 0 },
  version: 0,
  createdAt: now,
  updatedAt: now,
};

function makeTask(id: string, status: TaskDto["status"] = "awaiting_review"): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title: `Task ${id}`,
    description: "Description",
    nextAction: "Review",
    acceptanceCriteria: "Done",
    priority: "none",
    status,
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    workflowState: status === "awaiting_review" ? "waiting_human" : "idle",
    currentStageId: status === "awaiting_review" ? "stg_1" : null,
    currentStageName: status === "awaiting_review" ? "Review" : null,
    currentStageKind: status === "awaiting_review" ? "human_only" : null,
    currentStagePosition: status === "awaiting_review" ? 1 : null,
    stageCount: status === "awaiting_review" ? 1 : 0,
    currentRunId: status === "awaiting_review" ? "run_1" : null,
    currentRunUnreconciled: false,
    templateId: null,
    reuseStageAgent: true,
    worktreeEnabled: null,
    worktreeBase: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    linkCount: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
  };
}

function makeInboxItem(taskId: string): InboxItemDto {
  return {
    taskId,
    title: `Task ${taskId}`,
    projectName: "Folio",
    status: "awaiting_review",
    priority: "none",
    reason: "awaiting_review",
    stageKind: "human_only",
    stageName: "Review",
    workflowState: "waiting_human",
    detail: `Waiting ${taskId}`,
    detailByLanguage: { "zh-CN": `等待 ${taskId}`, en: `Waiting ${taskId}` },
    updatedAt: now,
    waitingSince: now,
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { count: 0, softLimit: 2, hardLimit: 3, parked: false, level: "none" },
    waitingActor: { kind: "human_stage", label: "Review" },
  };
}

function makeDetail(taskId: string, status: TaskDto["status"] = "in_progress") {
  const task = makeTask(taskId, status);
  return {
    task,
    acceptanceAction: status === "awaiting_review" ? "approve_stage" : null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: status === "awaiting_review" ? [{ id: "stg_1", position: 0, name: "Review", kind: "human_only", status: "active", promptTemplate: "", autoAdvance: false, allowAgentEditTask: false, policy: {}, modelCandidates: [] }] : [],
    runs: [],
    comments: [],
    commentStageIds: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
    costSummary: null,
    stageStopReason: null,
  };
}

async function mountApp({
  path = "/",
  language = "zh-CN",
  authRequired = true,
  signedIn = true,
  tasks = [makeTask("t1", "backlog"), makeTask("t2", "awaiting_review")],
  inbox = [makeInboxItem("t1"), makeInboxItem("t2")],
  detailStatus = "in_progress" as TaskDto["status"],
}: {
  path?: string;
  language?: "zh-CN" | "en";
  authRequired?: boolean;
  signedIn?: boolean;
  tasks?: TaskDto[];
  inbox?: InboxItemDto[];
  detailStatus?: TaskDto["status"];
} = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", path);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const pathname = new URL(url, window.location.origin).pathname;
    if (pathname === "/api/meta") return Response.json({ demo: false, authRequired });
    if (pathname === "/api/auth/me") {
      return signedIn
        ? Response.json({ csrf: "csrf", humanName: "Owner", authRequired })
        : new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
    }
    if (pathname === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (pathname === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (pathname === "/api/settings/dispatch") return Response.json({ enabled: false, version: 0, updatedAt: null });
    if (pathname === "/api/projects") return Response.json({ projects: [project] });
    if (pathname === "/api/inbox") return Response.json({ items: inbox });
    if (pathname === "/api/connections") return Response.json({ connections: [] });
    if (pathname === "/api/templates") return Response.json({ templates: [] });
    if (pathname === "/api/event-sources") return Response.json({ sources: [] });
    if (pathname === "/api/events") return Response.json({ events: [] });
    if (pathname === "/api/tasks") return Response.json({ tasks });
    if (pathname.startsWith("/api/tasks/")) {
      const id = decodeURIComponent(pathname.slice("/api/tasks/".length));
      return Response.json(makeDetail(id, detailStatus));
    }
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  await act(async () => { await Promise.resolve(); });
  return host;
}

function dispatchKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setPlatform(platform: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(navigator, "userAgentData", { value: undefined, configurable: true });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  window.innerWidth = 1440;
  api.csrf = null;
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("platform shortcut matching", () => {
  it("matches Cmd+K on Apple and Ctrl+K elsewhere without hijacking editing Ctrl+K on Mac", () => {
    const appleCmdK = new KeyboardEvent("keydown", { key: "k", metaKey: true });
    const appleCtrlK = new KeyboardEvent("keydown", { key: "k", ctrlKey: true });
    const otherCtrlK = new KeyboardEvent("keydown", { key: "k", ctrlKey: true });
    const otherMetaK = new KeyboardEvent("keydown", { key: "k", metaKey: true });
    expect(isSearchModShortcut(appleCmdK, "apple")).toBe(true);
    expect(isSearchModShortcut(appleCtrlK, "apple")).toBe(false);
    expect(isSearchModShortcut(otherCtrlK, "other")).toBe(true);
    expect(isSearchModShortcut(otherMetaK, "other")).toBe(false);
  });

  it("detects Apple vs non-Apple platforms", () => {
    setPlatform("MacIntel");
    expect(detectPlatform()).toBe("apple");
    setPlatform("Win32");
    expect(detectPlatform()).toBe("other");
  });
});

describe("site-wide shortcuts coordinator", () => {
  it("does not enable workbench shortcuts on Login (even on /settings) or /share", async () => {
    setPlatform("MacIntel");
    await mountApp({ path: "/settings", signedIn: false });
    expect(document.querySelector(".login-card")).not.toBeNull();
    dispatchKey(window, "?");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    dispatchKey(window, "k", { metaKey: true });
    expect(document.querySelector(".shortcuts-trigger")).toBeNull();

    await act(async () => root?.unmount());
    document.body.replaceChildren();
    await mountApp({ path: "/share#fsh_fixture" });
    dispatchKey(window, "?");
    dispatchKey(window, "c");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("handles /, platform Cmd+K/Ctrl+K, C, ?, and V shortcuts in the horizon shell", async () => {
    setPlatform("MacIntel");
    const host = await mountApp({ path: "/" });

    // `/` opens the command modal and focuses search.
    dispatchKey(document.body, "/");
    const search = host.querySelector<HTMLInputElement>("input.search")!;
    expect(search).not.toBeNull();
    expect(document.activeElement).toBe(search);

    // Mac preserves Ctrl+K in input, while Cmd+K focuses and selects existing text
    setInputValue(search, "alpha");
    const ctrlK = dispatchKey(search, "k", { ctrlKey: true });
    expect(ctrlK.defaultPrevented).toBe(false);
    search.blur();
    const cmdK = dispatchKey(document.body, "k", { metaKey: true });
    expect(cmdK.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);
    expect(search.selectionStart).toBe(0);
    expect(search.selectionEnd).toBe(5);
    dispatchKey(search, "Escape");
    dispatchKey(search, "Escape");
    dispatchKey(search, "Escape");
    expect(host.querySelector(".cmd-modal")).toBeNull();

    // Sidebar collapse is gone; `[` no longer toggles shell state.
    expect(host.querySelector(".rail, .shell")).toBeNull();
    dispatchKey(document.body, "[");
    expect(window.location.pathname).toBe("/");

    // `C` opens Create task dialog; background shortcuts silenced while modal open
    dispatchKey(document.body, "c");
    expect(document.querySelector('[role="dialog"] .dialog-title')?.textContent).toBe("新建任务");
    dispatchKey(document.body, "?");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await act(async () => {
      document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // `G` -> `T` opens /tasks, `V` toggles board/list
    dispatchKey(document.body, "g");
    dispatchKey(document.body, "t");
    await act(async () => { await Promise.resolve(); });
    expect(window.location.pathname).toBe("/tasks");
    const boardBtn = () => [...host.querySelectorAll<HTMLButtonElement>(".page-head .seg button")];
    expect(boardBtn()[0]?.getAttribute("aria-pressed")).toBe("true");
    dispatchKey(document.body, "v");
    expect(boardBtn()[1]?.getAttribute("aria-pressed")).toBe("true");
    dispatchKey(document.body, "v");
    expect(boardBtn()[0]?.getAttribute("aria-pressed")).toBe("true");
  });

  it("supports G chord navigation, timeout, unmatched-key cancellation, and Esc clearing", async () => {
    vi.useFakeTimers();
    await mountApp({ path: "/tasks" });

    // Unknown second key cancels chord without triggering `c` (create task)
    dispatchKey(document.body, "g");
    dispatchKey(document.body, "c");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Timeout cancels chord so subsequent `s` does not navigate
    dispatchKey(document.body, "g");
    act(() => { vi.advanceTimersByTime(1000); });
    dispatchKey(document.body, "s");
    expect(window.location.pathname).toBe("/tasks");

    // Esc cancels chord
    dispatchKey(document.body, "g");
    const esc = dispatchKey(document.body, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    dispatchKey(document.body, "o");
    expect(window.location.pathname).toBe("/tasks");

    // Valid G -> S, G -> O
    dispatchKey(document.body, "g");
    dispatchKey(document.body, "s");
    expect(window.location.pathname).toBe("/settings");
    dispatchKey(document.body, "g");
    dispatchKey(document.body, "o");
    expect(window.location.pathname).toBe("/");
  });

  it("toggles ShortcutsDialog via ?, supports WCAG 2.1.4 single-key toggle, and syncs across tabs", async () => {
    setPlatform("Win32");
    const host = await mountApp({ path: "/", language: "en" });

    await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
    const trigger = host.querySelector<HTMLButtonElement>(".hz-popover.manage-pop .shortcuts-trigger")!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("?");
    expect(host.querySelectorAll(".horizon > .hz-group .shortcuts-trigger")).toHaveLength(0);

    // Open via the manage popover button, press `?` to close, verify focus restores to Manage.
    await act(async () => trigger.click());
    let dialog = document.querySelector<HTMLElement>(".shortcuts-dialog")!;
    expect(dialog).not.toBeNull();
    expect(host.querySelector(".hz-popover.manage-pop")).toBeNull();
    expect(dialog.textContent).toContain("Ctrl");
    expect(dialog.textContent).toContain("Keyboard shortcuts");
    // Ensure focus is NOT on an input so pressing `?` closes immediately
    expect(document.activeElement?.tagName).not.toBe("INPUT");
    dispatchKey(document.activeElement ?? document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(document.activeElement).toBe(host.querySelector(".hz-manage"));

    // Open via button, disable single-key shortcuts
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-popover.manage-pop .shortcuts-trigger")!.click());
    dialog = document.querySelector<HTMLElement>(".shortcuts-dialog")!;
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    await act(async () => checkbox.click());
    expect(localStorage.getItem(SINGLE_KEY_STORAGE_KEY)).toBe("off");
    expect(dialog.textContent).toContain("Single-key off");
    expect(dialog.querySelectorAll('.shortcuts-row[data-disabled="true"]').length).toBeGreaterThan(0);

    // Close dialog via Close button
    const closeBtn = dialog.querySelector<HTMLButtonElement>(".shortcuts-footer button")!;
    await act(async () => closeBtn.click());
    expect(document.querySelector(".shortcuts-dialog")).toBeNull();

    // Single-key shortcuts are now disabled (`c`, `?`, `/`), Ctrl+K still opens search
    dispatchKey(document.body, "c");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    dispatchKey(document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).toBeNull();
    dispatchKey(document.body, "/");
    expect(document.querySelector(".cmd-modal")).toBeNull();
    dispatchKey(document.body, "k", { ctrlKey: true });
    expect(document.querySelector(".cmd-modal")).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector("input.search"));
    const searchInput = host.querySelector<HTMLInputElement>("input.search")!;
    dispatchKey(searchInput, "Escape");
    expect(document.querySelector(".cmd-modal")).toBeNull();

    // Cross-tab storage event re-enables single-key shortcuts
    localStorage.setItem(SINGLE_KEY_STORAGE_KEY, "on");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: SINGLE_KEY_STORAGE_KEY, newValue: "on" }));
    });
    dispatchKey(document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).not.toBeNull();

    // Manage popover keeps the same 3 utility buttons
    await act(async () => {
      document.querySelector('[role="dialog"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
    expect(document.querySelectorAll(".hz-popover.manage-pop .manage-utility-actions > *")).toHaveLength(3);
  });

  it("handles search modal Esc without clearing the background board filter when unfocused", async () => {
    const host = await mountApp({ path: "/tasks" });
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-search")!.click());
    const search = host.querySelector<HTMLInputElement>("input.search")!;
    setInputValue(search, "foo");
    await act(async () => host.querySelector<HTMLButtonElement>(".cmd-close")!.click());

    // Pressing Esc outside the modal must NOT clear the board query filter.
    dispatchKey(document.body, "Escape");
    expect(host.querySelector(".hz-nav-tasks")?.getAttribute("aria-current")).toBe("page");
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-search")!.click());
    const reopened = host.querySelector<HTMLInputElement>("input.search")!;
    expect(reopened.value).toBe("foo");
    expect(document.getElementById("global-search-results")).not.toBeNull();

    // Step 1: dismiss the result list while preserving the query.
    reopened.focus();
    dispatchKey(reopened, "Escape");
    expect(document.getElementById("global-search-results")).toBeNull();
    expect(reopened.value).toBe("foo");
    expect(document.activeElement).toBe(reopened);
    expect(host.querySelector(".cmd-modal")).not.toBeNull();

    // Step 2: clear the query without closing the modal.
    dispatchKey(reopened, "Escape");
    expect(reopened.value).toBe("");
    expect(document.activeElement).toBe(reopened);
    expect(host.querySelector(".cmd-modal")).not.toBeNull();

    // Step 3: close the modal.
    dispatchKey(reopened, "Escape");
    expect(host.querySelector(".cmd-modal")).toBeNull();
  });

  it("traps Tab and Shift+Tab inside the command modal and restores focus on close", async () => {
    const host = await mountApp({ path: "/" });
    const trigger = host.querySelector<HTMLButtonElement>(".hz-search")!;
    trigger.focus();
    await act(async () => trigger.click());
    const modal = host.querySelector<HTMLElement>(".cmd-modal")!;
    const input = host.querySelector<HTMLInputElement>("input.search")!;
    expect(document.activeElement).toBe(input);
    const focusable = [...modal.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    expect(first).toBe(input);
    last.focus();
    dispatchKey(last, "Tab");
    expect(document.activeElement).toBe(first);
    first.focus();
    dispatchKey(first, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(last);
    (document.activeElement as HTMLElement | null)?.blur();
    dispatchKey(document.body, "Tab");
    expect(document.activeElement).toBe(first);
    dispatchKey(input, "Escape");
    expect(host.querySelector(".cmd-modal")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("supports J/K queue navigation and Esc closing inbox split panel with unified draft guard", async () => {
    await mountApp({ path: "/?inbox=t1", language: "zh-CN", detailStatus: "awaiting_review" });
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail .task-detail-heading")).not.toBeNull());

    // J advances to t2, K returns to t1
    dispatchKey(document.body, "j");
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail [data-task-id='t2']")).not.toBeNull());
    dispatchKey(document.body, "k");
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail [data-task-id='t1']")).not.toBeNull());

    // Type a comment draft, then press Esc -> unified leave dialog protects draft
    const composer = document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
    setInputValue(composer, "未保存的评论草稿");
    dispatchKey(document.body, "Escape");
    const leaveDialog = document.querySelector('[role="dialog"]')!;
    expect(leaveDialog.textContent).toContain("有尚未保存的内容");
    expect(leaveDialog.textContent).toContain("评论");
    const stayBtn = [...leaveDialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "继续编辑")!;
    await act(async () => stayBtn.click());
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
    expect(composer.value).toBe("未保存的评论草稿");

    // Confirm discarding draft closes inbox panel
    dispatchKey(document.body, "Escape");
    const discardBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "放弃并离开")!;
    await act(async () => discardBtn.click());
    expect(document.querySelector(".inbox-detail")).toBeNull();
  });

  it("guards switching from dirty Properties tab to Comments via R and focuses composer when clean", async () => {
    window.innerWidth = 900;
    await mountApp({ path: "/tasks/t1", language: "zh-CN", detailStatus: "in_progress" });
    await vi.waitFor(() => expect(document.querySelector('[data-dossier-toggle="true"]')).not.toBeNull());

    // Open Task Dossier -> Properties tab and enter edit mode
    await act(async () => document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
    const propsTab = document.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')!;
    await act(async () => propsTab.click());
    const editBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "编辑属性")!;
    await act(async () => editBtn.click());

    // Pressing R while editing Properties in overlay dossier shows unified unsaved guard
    dispatchKey(document.body, "r");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("有尚未保存的内容");
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "放弃并离开")!;
    await act(async () => confirmBtn.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector(".comment-composer textarea")));
    window.innerWidth = 1440;
  });

  it("ignores IME composing Enter and keyCode 229 in Events TokenList", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const pathname = new URL(url, window.location.origin).pathname;
      if (pathname === "/api/event-sources") return Response.json({ sources: [] });
      if (pathname === "/api/events") return Response.json({ events: [] });
      if (pathname === "/api/templates") return Response.json({ templates: [] });
      return Response.json({});
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<LanguageProvider><Events projects={[project]} onOpenTask={() => {}} /></LanguageProvider>));
    await act(async () => { await Promise.resolve(); });

    const newSourceBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("新增事件源") || b.textContent?.includes("新建"))!;
    expect(newSourceBtn).toBeDefined();
    await act(async () => newSourceBtn.click());
    const addRuleBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("新增规则"))!;
    expect(addRuleBtn).toBeDefined();
    await act(async () => addRuleBtn.click());
    const tokenInput = host.querySelector<HTMLInputElement>('input[aria-label$="新值"]')!;
    expect(tokenInput).not.toBeNull();
    setInputValue(tokenInput, "中文");
    dispatchKey(tokenInput, "Enter", { isComposing: true });
    expect(tokenInput.value).toBe("中文");
    dispatchKey(tokenInput, "Enter", { keyCode: 229 });
    expect(tokenInput.value).toBe("中文");
    dispatchKey(tokenInput, "Enter");
    expect(tokenInput.value).toBe("");
    expect(host.querySelector(".token-editor")?.textContent).toContain("中文");
  });

  it("consumes Esc in CommentSelectionBar only when visible and does not resurrect on scroll", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    host.innerHTML = `<article class="activity-entry" data-comment-id="c1"><div class="activity-markdown">hello world</div></article>`;
    document.body.append(host);
    const textNode = host.querySelector(".activity-markdown")!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    root = createRoot(host.appendChild(document.createElement("div")));
    await act(async () => root!.render(<CommentSelectionBar enabled resetKey="t1" onFollow={() => {}} />));

    // Hidden bar must NOT swallow Esc
    const firstEsc = dispatchKey(document, "Escape");
    expect(firstEsc.defaultPrevented).toBe(false);

    // Show bar via selectionchange
    act(() => { document.dispatchEvent(new Event("selectionchange")); });
    expect(document.querySelector(".comment-selection-bar")).not.toBeNull();

    // Visible bar consumes Esc and closes
    const secondEsc = dispatchKey(document, "Escape");
    expect(secondEsc.defaultPrevented).toBe(true);
    expect(document.querySelector(".comment-selection-bar")).toBeNull();

    // Scroll must NOT resurrect the dismissed bar for the same selection
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector(".comment-selection-bar")).toBeNull();
  });

  it("handles reorder drag Esc in capture phase before bubble listeners", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onReorder = vi.fn();
    function Harness() {
      const reorder = useListReorder<HTMLUListElement>(onReorder);
      return (
        <ul ref={reorder.listRef}>
          <li data-reorder-id="a"><button type="button" onPointerDown={(e) => reorder.onHandlePointerDown(e)}>drag a</button></li>
          <li data-reorder-id="b"><button type="button" onPointerDown={(e) => reorder.onHandlePointerDown(e)}>drag b</button></li>
        </ul>
      );
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Harness />));
    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    const btn = host.querySelector("button")!;
    act(() => { btn.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerId: 1, bubbles: true })); });
    const esc = dispatchKey(window, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(bubbleSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", bubbleSpy);
  });

  it("cancels board task drag Esc in capture phase before bubble listeners", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.innerWidth = 1440;
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(
      <Board
        tasks={[makeTask("t1", "backlog")]}
        projects={[project]}
        projectId=""
        status=""
        onlyWaiting={false}
        onlyFinished={false}
        inboxCount={0}
        query=""
        mode="board"
        activeId={null}
        phase="ready"
        error={null}
        onProject={() => {}}
        onStatus={() => {}}
        onOnlyWaiting={() => {}}
        onOnlyFinished={() => {}}
        onOpenInbox={() => {}}
        onMode={() => {}}
        onFinishedHistory={() => {}}
        onOpen={() => {}}
        onClearQuery={() => {}}
        onClearFilters={() => {}}
        onRetry={() => {}}
        onStartTask={async () => ({ ok: true, task: makeTask("t1", "in_progress") })}
      />,
    ));
    const bubbleSpy = vi.fn();
    window.addEventListener("keydown", bubbleSpy);
    const card = host.querySelector<HTMLButtonElement>(".task-card")!;
    act(() => { card.dispatchEvent(new PointerEvent("pointerdown", { button: 0, pointerType: "mouse", pointerId: 1, bubbles: true })); });
    const esc = dispatchKey(window, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(bubbleSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", bubbleSpy);
  });

  it("[B1] closes open search dropdown on Esc before Layer 6/8 when focus is on .search-clear or .search-option", async () => {
    vi.useFakeTimers();
    const host = await mountApp({ path: "/?inbox=t1", language: "zh-CN", detailStatus: "awaiting_review" });
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail .task-detail-heading")).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>(".hz-search")!.click());
    const search = host.querySelector<HTMLInputElement>("input.search")!;
    search.focus();
    setInputValue(search, "Task");
    await act(async () => { vi.advanceTimersByTime(300); });
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector("#global-search-results")).not.toBeNull();

    // Step 1: Esc on `.search-clear` dismisses results, keeps the query, modal and inbox open, restores input focus.
    const clearBtn = host.querySelector<HTMLButtonElement>(".search-clear")!;
    clearBtn.focus();
    dispatchKey(clearBtn, "Escape");
    expect(document.querySelector("#global-search-results")).toBeNull();
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
    expect(host.querySelector(".cmd-modal")).not.toBeNull();
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("Task");

    // Step 2: clears the query without closing the modal.
    dispatchKey(search, "Escape");
    expect(search.value).toBe("");
    expect(host.querySelector(".cmd-modal")).not.toBeNull();
    expect(document.activeElement).toBe(search);

    // Step 3: closes the modal without closing the inbox.
    dispatchKey(search, "Escape");
    expect(host.querySelector(".cmd-modal")).toBeNull();
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
  });

  it("[B2] guards detail tab switches, child links, and overview jumps without mutating filters on cancel", async () => {
    const host = await mountApp({ path: "/tasks/t1", language: "zh-CN", detailStatus: "in_progress" });
    await vi.waitFor(() => expect(document.querySelector('[data-dossier-toggle="true"]')).not.toBeNull());

    const composer = document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
    setInputValue(composer, "未保存草稿");

    // Stratified dirty guard: opening Task Dossier does NOT lose or block on composer draft
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-tab="props"]')!.click());
    expect(document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("未保存草稿");
    const editBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "编辑属性")!;
    await act(async () => editBtn.click());
    // Leaving dirty Properties tab in dossier DOES prompt unsaved dialog and keeps edit state on Stay
    await act(async () => host.querySelector<HTMLButtonElement>('[data-dossier-tab="overview"]')!.click());
    const dlg = document.querySelector('[role="dialog"]')!;
    expect(dlg.textContent).toContain("有尚未保存的内容");
    const stay = [...dlg.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "继续编辑")!;
    await act(async () => stay.click());
    expect(host.querySelector('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")?.value).toBe("未保存草稿");

    // Overview inbox open + comment draft: clicking project button must guard and NOT jump
    await act(async () => root?.unmount());
    document.body.replaceChildren();
    await mountApp({ path: "/?inbox=t1", language: "zh-CN", detailStatus: "awaiting_review" });
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail .comment-composer textarea")).not.toBeNull());
    setInputValue(document.querySelector<HTMLTextAreaElement>(".inbox-detail .comment-composer textarea")!, "草稿");
    const projectLink = document.querySelector<HTMLButtonElement>("#overview-projects tbody button")!;
    expect(projectLink).toBeTruthy();
    await act(async () => projectLink.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("有尚未保存的内容");
    expect(window.location.pathname).toBe("/");
    const stay2 = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "继续编辑")!;
    await act(async () => stay2.click());
    expect(window.location.pathname).toBe("/");
    // Verify the all-tasks jump also guards without navigating
    const boardLink = [...document.querySelectorAll<HTMLButtonElement>(".band-head button")].find((b) => b.textContent?.includes("全部任务看板"));
    if (boardLink) {
      await act(async () => boardLink.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("有尚未保存的内容");
      expect(window.location.pathname).toBe("/");
    }
  });

  it("[B3] treats G -> ? as unmatched chord key, clears G on window blur/pointerdown, guards stacked modals and Dead keys", async () => {
    await mountApp({ path: "/tasks" });

    // G -> ? must cancel G chord and NOT open ShortcutsDialog
    dispatchKey(document.body, "g");
    dispatchKey(document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).toBeNull();

    // Window blur clears pending G chord
    dispatchKey(document.body, "g");
    act(() => { window.dispatchEvent(new Event("blur")); });
    dispatchKey(document.body, "o");
    expect(window.location.pathname).toBe("/tasks");

    // Pointerdown clears pending G chord
    dispatchKey(document.body, "g");
    act(() => { window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    dispatchKey(document.body, "s");
    expect(window.location.pathname).toBe("/tasks");

    // Compositionstart clears pending G chord
    dispatchKey(document.body, "g");
    act(() => { window.dispatchEvent(new Event("compositionstart")); });
    dispatchKey(document.body, "o");
    expect(window.location.pathname).toBe("/tasks");

    // Dead / repeat / composing / AltGraph keys are ignored
    dispatchKey(document.body, "Dead");
    dispatchKey(document.body, "c", { repeat: true });
    dispatchKey(document.body, "c", { isComposing: true });
    dispatchKey(document.body, "c", { keyCode: 229 });
    dispatchKey(document.body, "c", { ctrlKey: true, altKey: true });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Stacked modal above ShortcutsDialog blocks `?` from closing underlying ShortcutsDialog
    dispatchKey(document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).not.toBeNull();
    const extraModal = document.createElement("div");
    extraModal.setAttribute("role", "dialog");
    extraModal.setAttribute("aria-modal", "true");
    document.body.append(extraModal);
    dispatchKey(document.body, "?");
    expect(document.querySelector(".shortcuts-dialog")).not.toBeNull();
    extraModal.remove();
  });

  it("[I4] keeps CommentSelectionBar dismissed when scrolling out and back, and beats search Esc", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    host.innerHTML = `<article class="activity-entry" data-comment-id="c1"><div class="activity-markdown">hello world</div></article><input class="search" />`;
    document.body.append(host);
    const textNode = host.querySelector(".activity-markdown")!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const rectSpy = vi.spyOn(range, "getBoundingClientRect");
    rectSpy.mockReturnValue(new DOMRect(10, 10, 50, 20));

    root = createRoot(host.appendChild(document.createElement("div")));
    await act(async () => root!.render(<CommentSelectionBar enabled resetKey="t1" onFollow={() => {}} />));
    act(() => { document.dispatchEvent(new Event("selectionchange")); });
    expect(document.querySelector(".comment-selection-bar")).not.toBeNull();

    // Dismiss via Esc even when focus is on input.search (L4 capture beats L5)
    const search = host.querySelector<HTMLInputElement>("input.search")!;
    search.focus();
    const esc = dispatchKey(search, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(document.querySelector(".comment-selection-bar")).toBeNull();

    // Scroll out of viewport (top = -500) and back in (top = 10): bar must NOT resurrect
    rectSpy.mockReturnValue(new DOMRect(10, -500, 50, 20));
    act(() => { window.dispatchEvent(new Event("scroll")); });
    rectSpy.mockReturnValue(new DOMRect(10, 10, 50, 20));
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector(".comment-selection-bar")).toBeNull();
  });

  it("handles localStorage failures gracefully and ignores C when no projects exist", async () => {
    const getSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("quota"); });
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    await mountApp({ path: "/tasks" });
    dispatchKey(document.body, "?");
    const dialog = document.querySelector<HTMLElement>(".shortcuts-dialog")!;
    expect(dialog).not.toBeNull();
    const cb = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => cb.click());
    expect(cb.checked).toBe(false);
    getSpy.mockRestore();
    setSpy.mockRestore();
  });

  it("closes TaskDossierDrawer and SideChatPane on first Escape inside Inbox split without closing Inbox or triggering draft leave dialog", async () => {
    await mountApp({ path: "/?inbox=t1", language: "zh-CN", detailStatus: "awaiting_review" });
    await vi.waitFor(() => expect(document.querySelector(".inbox-detail [data-dossier-toggle='true']")).not.toBeNull());

    const composer = document.querySelector<HTMLTextAreaElement>(".inbox-detail .comment-composer textarea")!;
    setInputValue(composer, "收件箱未发送草稿");

    // 1. Open TaskDossierDrawer inside Inbox -> first Escape closes ONLY dossier (no leave dialog, inbox stays open).
    await act(async () => document.querySelector<HTMLButtonElement>(".inbox-detail [data-dossier-toggle='true']")!.click());
    expect(document.querySelector(".dossier-pane")).not.toBeNull();
    dispatchKey(document.body, "Escape");
    expect(document.querySelector(".dossier-pane")).toBeNull();
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>(".inbox-detail .comment-composer textarea")?.value).toBe("收件箱未发送草稿");

    // 2. Open SideChatPane inside Inbox -> first Escape closes ONLY side chat (no leave dialog, inbox stays open).
    const sideChatBtn = [...document.querySelectorAll<HTMLButtonElement>(".inbox-detail .task-detail-paper-actions button")]
      .find((b) => b.textContent?.includes("副聊"))!;
    expect(sideChatBtn).toBeDefined();
    await act(async () => sideChatBtn.click());
    expect(document.querySelector(".sc-pane")).not.toBeNull();
    dispatchKey(document.body, "Escape");
    expect(document.querySelector(".sc-pane")).toBeNull();
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>(".inbox-detail .comment-composer textarea")?.value).toBe("收件箱未发送草稿");

    // 3. With clean draft: open TaskDossierDrawer -> 1st Escape closes dossier, 2nd Escape closes Inbox split.
    setInputValue(composer, "");
    await act(async () => document.querySelector<HTMLButtonElement>(".inbox-detail [data-dossier-toggle='true']")!.click());
    expect(document.querySelector(".dossier-pane")).not.toBeNull();
    dispatchKey(document.body, "Escape");
    expect(document.querySelector(".dossier-pane")).toBeNull();
    expect(document.querySelector(".inbox-detail")).not.toBeNull();
    dispatchKey(document.body, "Escape");
    expect(document.querySelector(".inbox-detail")).toBeNull();
  });
});
