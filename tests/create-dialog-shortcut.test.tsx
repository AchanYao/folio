// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto } from "../shared/dto/collaboration.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import {
  isSubmitModShortcut,
  SINGLE_KEY_STORAGE_KEY,
  submitAriaKeyShortcuts,
  type ShortcutPlatform,
} from "../client/src/lib/shortcuts.js";
import { CreateDialog, type CreateResult } from "../client/src/features/create/create-dialog.js";
import { ShortcutsDialog } from "../client/src/features/shell/shortcuts-dialog.js";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

const baseProject: ProjectDto = {
  id: "prj_1",
  name: "Folio",
  summary: "",
  defaultTemplateId: "tpl_1",
  defaultConnectionId: "con_1",
  defaultCwd: "/work/folio",
  defaultModelCandidates: [],
  defaultPromptTemplate: "",
  worktreeEnabled: false,
  worktreeBase: null,
  maxConcurrency: 0,
  isDefault: true,
  version: 1,
  archivedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
  counts: {
    backlog: 0,
    in_progress: 0,
    awaiting_review: 0,
    blocked: 0,
    done: 0,
    closed: 0,
  },
};

const baseTemplate: WorkflowTemplateDto = {
  id: "tpl_1",
  name: "Standard",
  description: "",
  catalogConnectionId: null,
  maxRejects: 3,
  rejectLimitPrompt: "",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
  version: 1,
  stages: [],
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
};

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_new",
    projectId: "prj_1",
    templateId: "tpl_1",
    title: "Shortcut task",
    description: "desc",
    acceptanceCriteria: "",
    nextAction: "",
    priority: "none",
    taskTypeId: null,
    status: "backlog",
    workflowState: "idle",
    worktreeEnabled: null,
    worktreeBase: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  } as TaskDto;
}

function makeAttachment(overrides: Partial<AttachmentDto> = {}): AttachmentDto {
  return {
    id: "att_1",
    taskId: "tsk_new",
    stageRunId: null,
    filename: "note.png",
    mimeType: "image/png",
    sizeBytes: 12,
    sha256: "abc",
    storageBackend: "local",
    uploadedByType: "human",
    uploadedByName: "Owner",
    createdAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function dispatchKey(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderCreateDialog({
  kind = "task",
  language = "zh-CN",
  platform,
  onCreated = vi.fn(),
  onRefresh = vi.fn(),
  onClose = vi.fn(),
}: {
  kind?: "task" | "project" | null;
  language?: "zh-CN" | "en";
  platform?: ShortcutPlatform;
  onCreated?: (res: CreateResult) => void;
  onRefresh?: () => void;
  onClose?: () => void;
} = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <CreateDialog
          kind={kind}
          platform={platform}
          projects={[baseProject]}
          defaultProjectId="prj_1"
          templates={[baseTemplate]}
          templateResource={{ loaded: true, error: null, retry: vi.fn() }}
          connections={[]}
          onClose={onClose}
          onRefresh={onRefresh}
          onCreated={onCreated}
        />
      </LanguageProvider>,
    );
  });
  return { onCreated, onRefresh, onClose };
}

function getDialog(): HTMLElement {
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("Dialog not rendered");
  return dialog;
}

function getSubmitButton(): HTMLButtonElement {
  const btn = getDialog().querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!btn) throw new Error("Submit button not rendered");
  return btn;
}

function setNavigatorPlatform(platform: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
  Object.defineProperty(navigator, "userAgentData", { value: undefined, configurable: true });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-1");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("submit shortcut helpers", () => {
  it("matches both Cmd+Enter and Ctrl+Enter while rejecting Alt, Shift, and AltGraph", () => {
    const altGraphEvent = new KeyboardEvent("keydown", { key: "Enter", metaKey: true });
    Object.defineProperty(altGraphEvent, "getModifierState", {
      value: (key: string) => key === "AltGraph",
    });
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }))).toBe(true);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))).toBe(true);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, ctrlKey: true }))).toBe(true);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter" }))).toBe(false);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }))).toBe(false);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", altKey: true }))).toBe(false);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSubmitModShortcut(altGraphEvent)).toBe(false);
    expect(isSubmitModShortcut(new KeyboardEvent("keydown", { key: "k", metaKey: true }))).toBe(false);
  });

  it("formats platform-specific aria-keyshortcuts", () => {
    expect(submitAriaKeyShortcuts("apple")).toBe("Meta+Enter");
    expect(submitAriaKeyShortcuts("other")).toBe("Control+Enter");
  });
});

describe("CreateDialog shortcut submit", () => {
  it.each([
    ["title", () => getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, { metaKey: true }],
    ["description", () => getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!, { ctrlKey: true }],
    ["acceptanceCriteria", () => {
      const summary = getDialog().querySelector<HTMLElement>("details.stage-advanced > summary")!;
      if (!summary.parentElement?.hasAttribute("open")) act(() => summary.click());
      return getDialog().querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!;
    }, { metaKey: true }],
    ["nextAction", () => {
      const summary = getDialog().querySelector<HTMLElement>("details.stage-advanced > summary")!;
      if (!summary.parentElement?.hasAttribute("open")) act(() => summary.click());
      return getDialog().querySelector<HTMLInputElement>('input[name="nextAction"]')!;
    }, { ctrlKey: true }],
    ["priority select", () => getDialog().querySelector<HTMLSelectElement>('select[aria-label="优先级"]')!, { metaKey: true }],
    ["startNow checkbox", () => getDialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!, { ctrlKey: true }],
    ["dialog body", () => getDialog(), { metaKey: true }],
  ])("submits from %s with Cmd/Ctrl+Enter and respects startNow", async (_label, getTarget, mod) => {
    const requestSpy = vi.spyOn(api, "request").mockImplementation(async (url: string) => {
      if (url === "/api/tasks") return { task: makeTask() };
      if (url === "/api/tasks/tsk_new/start") return { task: makeTask({ status: "in_progress" }) };
      return {};
    });
    const { onCreated } = await renderCreateDialog({ platform: "apple" });
    setFieldValue(getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, "New task title");

    const target = getTarget();
    const ev = dispatchKey(target, "Enter", mod);
    expect(ev.defaultPrevented).toBe(true);
    await flushPromises();

    expect(requestSpy).toHaveBeenCalledWith("/api/tasks", expect.objectContaining({ method: "POST" }));
    expect(requestSpy).toHaveBeenCalledWith("/api/tasks/tsk_new/start", expect.objectContaining({ method: "POST" }));
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("respects unchecked startAfterCreating when submitting via shortcut", async () => {
    const requestSpy = vi.spyOn(api, "request").mockResolvedValue({ task: makeTask() });
    const { onCreated } = await renderCreateDialog({ platform: "other" });
    const startCheckbox = getDialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => startCheckbox.click());
    expect(startCheckbox.checked).toBe(false);
    setFieldValue(getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, "Deferred task");

    dispatchKey(getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!, "Enter", { ctrlKey: true });
    await flushPromises();

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy).toHaveBeenCalledWith("/api/tasks", expect.objectContaining({ method: "POST" }));
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("uploads pending attachments in order and retries upload/start recovery state via shortcut", async () => {
    const events: string[] = [];
    let uploadAttempts = 0;
    let startAttempts = 0;
    vi.spyOn(api, "request").mockImplementation(async (url: string, init?: RequestInit) => {
      events.push(`${init?.method ?? "GET"}:${url}`);
      if (url === "/api/tasks") return { task: makeTask({ templateId: null }) };
      if (url === "/api/tasks/tsk_new/start") {
        startAttempts += 1;
        if (startAttempts === 1) throw new Error("start failed");
        return { task: makeTask({ status: "in_progress" }) };
      }
      return {};
    });
    vi.spyOn(api, "upload").mockImplementation(async (url: string) => {
      events.push(`UPLOAD:${url}`);
      uploadAttempts += 1;
      if (uploadAttempts === 1) throw new Error("upload failed");
      return { attachment: makeAttachment() };
    });

    const { onCreated } = await renderCreateDialog({ platform: "apple" });
    setFieldValue(getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, "Task with image");
    const desc = getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!;
    const file = new File(["png"], "shot.png", { type: "image/png" });
    act(() => {
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: { files: [file], items: [] },
      });
      desc.dispatchEvent(pasteEvent);
    });

    // Attempt 1: create succeeds, upload fails -> enters recovery state
    dispatchKey(desc, "Enter", { metaKey: true });
    await flushPromises();
    expect(onCreated).not.toHaveBeenCalled();
    expect(getSubmitButton().textContent).toBe("重试上传并启动");

    // Attempt 2 (shortcut retry): upload succeeds, start fails -> stays in recovery state
    dispatchKey(getDialog(), "Enter", { ctrlKey: true });
    await flushPromises();
    expect(onCreated).not.toHaveBeenCalled();
    expect(getSubmitButton().textContent).toBe("重试启动流程");

    // Attempt 3 (shortcut retry): start succeeds -> completes without re-creating or re-uploading
    dispatchKey(getDialog(), "Enter", { metaKey: true });
    await flushPromises();
    expect(events).toEqual([
      "POST:/api/tasks",
      "UPLOAD:/api/tasks/tsk_new/attachments",
      "UPLOAD:/api/tasks/tsk_new/attachments",
      "POST:/api/tasks/tsk_new/start",
      "POST:/api/tasks/tsk_new/start",
    ]);
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("blocks empty title via constraint validation without posting and focuses title input", async () => {
    const requestSpy = vi.spyOn(api, "request");
    await renderCreateDialog({ platform: "apple" });
    const title = getDialog().querySelector<HTMLInputElement>('input[name="title"]')!;
    const desc = getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!;
    desc.focus();

    const ev = dispatchKey(desc, "Enter", { metaKey: true });
    expect(ev.defaultPrevented).toBe(true);
    await flushPromises();

    expect(requestSpy).not.toHaveBeenCalled();
    expect(title.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(title);
  });

  it("does not submit on plain, Shift, Alt, AltGraph Enter, IME composing, keyCode 229, or repeat", async () => {
    const requestSpy = vi.spyOn(api, "request").mockResolvedValue({ task: makeTask() });
    await renderCreateDialog({ platform: "other" });
    const title = getDialog().querySelector<HTMLInputElement>('input[name="title"]')!;
    const desc = getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!;
    const summary = getDialog().querySelector<HTMLElement>("details.stage-advanced > summary")!;
    act(() => summary.click());
    const acceptance = getDialog().querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!;
    setFieldValue(title, "Keep newlines");

    for (const target of [desc, acceptance]) {
      expect(dispatchKey(target, "Enter").defaultPrevented).toBe(false);
      expect(dispatchKey(target, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
      expect(dispatchKey(target, "Enter", { altKey: true }).defaultPrevented).toBe(false);
      expect(dispatchKey(target, "Enter", { ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
      const altGraphEvent = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
      Object.defineProperty(altGraphEvent, "getModifierState", {
        value: (key: string) => key === "AltGraph",
      });
      act(() => {
        target.dispatchEvent(altGraphEvent);
      });
      expect(altGraphEvent.defaultPrevented).toBe(false);
      expect(dispatchKey(target, "Enter", { ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
      expect(dispatchKey(target, "Enter", { ctrlKey: true, keyCode: 229 }).defaultPrevented).toBe(false);
    }

    // Repeat still prevents default so holding key does not insert extra newlines, but does not submit
    expect(dispatchKey(desc, "Enter", { ctrlKey: true, repeat: true }).defaultPrevented).toBe(true);
    await flushPromises();
    expect(requestSpy).not.toHaveBeenCalled();

    // Default-prevented event is ignored
    const handled = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    handled.preventDefault();
    act(() => {
      desc.dispatchEvent(handled);
    });
    await flushPromises();
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it("prevents duplicate submission while a request is in flight", async () => {
    let resolveCreate!: (value: { task: TaskDto }) => void;
    const requestSpy = vi.spyOn(api, "request").mockImplementation((url: string) => {
      if (url === "/api/tasks") {
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      }
      return Promise.resolve({ task: makeTask({ status: "in_progress" }) });
    });
    const { onCreated } = await renderCreateDialog({ platform: "apple" });
    setFieldValue(getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, "Single submit");
    const title = getDialog().querySelector<HTMLInputElement>('input[name="title"]')!;

    dispatchKey(title, "Enter", { metaKey: true });
    dispatchKey(title, "Enter", { ctrlKey: true });
    expect(requestSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCreate({ task: makeTask() });
    });
    await flushPromises();
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("does not trigger shortcut submit, hint, or aria-keyshortcuts for CreateDialog kind=project", async () => {
    const requestSpy = vi.spyOn(api, "request");
    await renderCreateDialog({ kind: "project", platform: "apple" });
    const name = getDialog().querySelector<HTMLInputElement>('input[name="name"]')!;
    setFieldValue(name, "New project");
    const ev = dispatchKey(name, "Enter", { metaKey: true });
    expect(ev.defaultPrevented).toBe(false);
    await flushPromises();
    expect(requestSpy).not.toHaveBeenCalled();
    expect(getSubmitButton().hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(getDialog().querySelector(".create-submit-hint")).toBeNull();
  });

  it("works even when WCAG 2.1.4 single-key shortcuts are disabled", async () => {
    localStorage.setItem(SINGLE_KEY_STORAGE_KEY, "off");
    const requestSpy = vi.spyOn(api, "request").mockResolvedValue({ task: makeTask() });
    const { onCreated } = await renderCreateDialog({ platform: "apple" });
    setFieldValue(getDialog().querySelector<HTMLInputElement>('input[name="title"]')!, "Accessible submit");

    dispatchKey(getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]')!, "Enter", { metaKey: true });
    await flushPromises();
    expect(requestSpy).toHaveBeenCalledWith("/api/tasks", expect.objectContaining({ method: "POST" }));
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it.each([
    ["apple", "zh-CN", "Meta+Enter", "按 ⌘Enter 提交"],
    ["apple", "en", "Meta+Enter", "⌘Enter to submit"],
    ["other", "zh-CN", "Control+Enter", "按 Ctrl+Enter 提交"],
    ["other", "en", "Control+Enter", "Ctrl+Enter to submit"],
  ] as const)("renders localized hint and aria-keyshortcuts for %s / %s without setting aria-describedby or changing submit text", async (platform, language, ariaKey, hintText) => {
    await renderCreateDialog({ platform, language });
    const submitBtn = getSubmitButton();
    expect(submitBtn.textContent).toBe(language === "zh-CN" ? "保存" : "Save");
    expect(submitBtn.getAttribute("aria-keyshortcuts")).toBe(ariaKey);
    expect(getDialog().hasAttribute("aria-describedby")).toBe(false);
    expect(getDialog().querySelector(".create-submit-hint")?.textContent).toBe(hintText);
  });

  it("falls back to detectPlatform() when platform prop is omitted", async () => {
    setNavigatorPlatform("MacIntel");
    await renderCreateDialog({ language: "zh-CN" });
    expect(getSubmitButton().getAttribute("aria-keyshortcuts")).toBe("Meta+Enter");
    expect(getDialog().querySelector(".create-submit-hint")?.textContent).toBe("按 ⌘Enter 提交");

    setNavigatorPlatform("Win32");
    await act(async () => root?.render(
      <LanguageProvider>
        <CreateDialog
          kind="task"
          projects={[baseProject]}
          defaultProjectId="prj_1"
          templates={[baseTemplate]}
          templateResource={{ loaded: true, error: null, retry: vi.fn() }}
          connections={[]}
          onClose={vi.fn()}
          onRefresh={vi.fn()}
          onCreated={vi.fn()}
        />
      </LanguageProvider>,
    ));
    expect(getSubmitButton().getAttribute("aria-keyshortcuts")).toBe("Control+Enter");
    expect(getDialog().querySelector(".create-submit-hint")?.textContent).toBe("按 Ctrl+Enter 提交");
  });
});

describe("ShortcutsDialog new-task submit entry", () => {
  it.each([
    ["apple", "zh-CN", "提交新建任务（新建弹窗内）", "⌘", "Enter", "⌘Enter 提交"],
    ["apple", "en", "Submit new task (in dialog)", "⌘", "Enter", "⌘Enter, and Esc"],
    ["other", "zh-CN", "提交新建任务（新建弹窗内）", "Ctrl", "Enter", "Ctrl+Enter 提交"],
    ["other", "en", "Submit new task (in dialog)", "Ctrl", "Enter", "Ctrl+Enter, and Esc"],
  ] as const)("lists submit new task row and keeps it active when single-key is off (%s / %s)", async (platform, language, rowLabel, modCap, enterCap, hintPart) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    await act(async () => {
      root?.render(
        <LanguageProvider>
          <ShortcutsDialog
            open
            onOpenChange={vi.fn()}
            platform={platform}
            singleKeyEnabled={false}
            onSingleKeyChange={vi.fn()}
          />
        </LanguageProvider>,
      );
    });
    const dialog = document.body.querySelector<HTMLElement>(".shortcuts-dialog")!;
    expect(dialog.querySelector(".shortcuts-toggle-hint")?.textContent).toContain(hintPart);
    const rows = [...dialog.querySelectorAll<HTMLElement>(".shortcuts-row")];
    const postIdx = rows.findIndex((row) => row.querySelector(".shortcuts-label")?.textContent?.includes(language === "zh-CN" ? "发送评论" : "Post comment"));
    const submitIdx = rows.findIndex((row) => row.querySelector(".shortcuts-label")?.textContent === rowLabel);
    expect(postIdx).toBeGreaterThanOrEqual(0);
    expect(submitIdx).toBe(postIdx + 1);
    const submitRow = rows[submitIdx]!;
    expect(submitRow.getAttribute("data-disabled")).toBeNull();
    const caps = [...submitRow.querySelectorAll("kbd")].map((el) => el.textContent);
    expect(caps).toEqual([modCap, enterCap]);
  });
});
