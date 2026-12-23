// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto } from "../shared/dto/collaboration.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import { ApiError, api } from "../client/src/lib/api.js";
import { MAX_ATTACHMENT_BYTES } from "../client/src/lib/labels.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { CreateDialog, type CreateResult } from "../client/src/features/create/create-dialog.js";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let createdUrls: string[] = [];
let revokedUrls: string[] = [];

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
    templateId: null,
    title: "Test task",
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
    filename: "shot.png",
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  createdUrls = [];
  revokedUrls = [];
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:create-mock-${++seq}`;
    createdUrls.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    revokedUrls.push(url);
  });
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
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderDialog(props: {
  kind?: "task" | "project" | null;
  onClose?: () => void;
  onRefresh?: () => void;
  onCreated?: (res: CreateResult) => void;
} = {}) {
  const onClose = props.onClose ?? vi.fn();
  const onRefresh = props.onRefresh ?? vi.fn();
  const onCreated = props.onCreated ?? vi.fn();
  await act(async () => {
    root?.render(
      <LanguageProvider>
        <CreateDialog
          kind={props.kind === undefined ? "task" : props.kind}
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
  return { onClose, onRefresh, onCreated };
}

function getDialog(): HTMLElement {
  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("Dialog not rendered");
  return dialog;
}

function getDescription(): HTMLTextAreaElement {
  const el = getDialog().querySelector<HTMLTextAreaElement>('textarea[name="description"]');
  if (!el) throw new Error("Description textarea not found");
  return el;
}

function getTitleInput(): HTMLInputElement {
  const el = getDialog().querySelector<HTMLInputElement>('input[name="title"]');
  if (!el) throw new Error("Title input not found");
  return el;
}

function getForm(): HTMLFormElement {
  const el = getDialog().querySelector<HTMLFormElement>("form");
  if (!el) throw new Error("Form not found");
  return el;
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function dispatchPaste(target: HTMLElement, clipboardData: Record<string, unknown>): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData, configurable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function dispatchDragEvent(target: HTMLElement, type: string, dataTransfer: Record<string, unknown>): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer, configurable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

async function submitForm() {
  const form = getForm();
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("Missing element to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
}

describe("CreateDialog description paste & drop attachments", () => {
  it("leaves plain text paste untouched and renders no draft bar", async () => {
    await renderDialog();
    const textarea = getDescription();
    const event = dispatchPaste(textarea, {
      files: [],
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
    });
    expect(event.defaultPrevented).toBe(false);
    expect(getDialog().querySelector(".comment-draft-bar")).toBeNull();
  });

  it("stages single/multiple files from clipboardData.files and items, generates safe fallback names, and keeps pills outside <label>", async () => {
    await renderDialog();
    const textarea = getDescription();
    await setInputValue(textarea, "existing body");

    // 1. clipboardData.files path with empty filename + normal filename
    const unnamedPng = new File(["png"], "   ", { type: "image/png" });
    const pdfFile = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
    const ev1 = dispatchPaste(textarea, {
      files: [unnamedPng, pdfFile],
      items: [{ kind: "file", getAsFile: () => unnamedPng }], // must NOT double-read items
    });
    expect(ev1.defaultPrevented).toBe(true);
    expect(textarea.value).toBe("existing body");

    // 2. clipboardData.items fallback path with control-char/blank names
    const unnamedPdf = new File(["p2"], "\u0000\n", { type: "application/pdf" });
    const unnamedTxt = new File(["t"], "", { type: "text/plain" });
    const unnamedBin = new File(["b"], "", { type: "application/octet-stream" });
    const ev2 = dispatchPaste(textarea, {
      files: [],
      items: [
        { kind: "file", getAsFile: () => unnamedPdf },
        { kind: "file", getAsFile: () => unnamedTxt },
        { kind: "file", getAsFile: () => unnamedBin },
      ],
    });
    expect(ev2.defaultPrevented).toBe(true);

    const dialog = getDialog();
    const bar = dialog.querySelector(".comment-draft-bar");
    expect(bar).not.toBeNull();
    // Accessibility: pending upload bar and remove buttons must NOT be nested inside <label>
    expect(bar?.closest("label")).toBeNull();

    const pills = [...dialog.querySelectorAll(".comment-draft-pill")];
    expect(pills).toHaveLength(5);
    expect(pills[0]!.textContent).toContain("pasted-image-1.png");
    expect(pills[0]!.querySelector("img.comment-draft-thumb")).not.toBeNull();
    expect(pills[0]!.textContent).toContain("待上传");
    expect(pills[1]!.textContent).toContain("spec.pdf");
    expect(pills[1]!.querySelector("img.comment-draft-thumb")).toBeNull();
    expect(pills[2]!.textContent).toContain("pasted-file-2.pdf");
    expect(pills[3]!.textContent).toContain("pasted-file-3.txt");
    expect(pills[4]!.textContent).toContain("pasted-file-4");
  });

  it("supports drag and drop of files onto the description container and ignores non-file drags", async () => {
    await renderDialog();
    const container = getDialog().querySelector<HTMLElement>(".create-description-field");
    expect(container).not.toBeNull();

    // Non-file drag should not prevent default or show dragging state
    const textDrag = dispatchDragEvent(container!, "dragover", { types: ["text/plain"] });
    expect(textDrag.defaultPrevented).toBe(false);
    expect(container!.classList.contains("dragging")).toBe(false);

    // File drag activates highlight and drop hint
    const fileDrag = dispatchDragEvent(container!, "dragover", { types: ["Files"] });
    expect(fileDrag.defaultPrevented).toBe(true);
    expect(container!.classList.contains("dragging")).toBe(true);
    expect(container!.textContent).toContain("松开以添加到待上传列表");

    // Drop adds file and clears dragging highlight
    const dropped = new File(["img"], "drop.webp", { type: "image/webp" });
    const dropEv = dispatchDragEvent(container!, "drop", { types: ["Files"], files: [dropped] });
    expect(dropEv.defaultPrevented).toBe(true);
    expect(container!.classList.contains("dragging")).toBe(false);
    expect(container!.textContent).toContain("drop.webp");
  });

  it("blocks files over 25 MiB and caps at 20 while keeping valid files", async () => {
    await renderDialog();
    const textarea = getDescription();

    const tooBig = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(tooBig, "size", { value: MAX_ATTACHMENT_BYTES + 1 });
    const valid = new File(["ok"], "ok.png", { type: "image/png" });
    dispatchPaste(textarea, { files: [tooBig, valid] });

    const dialog = getDialog();
    expect(dialog.textContent).toContain("huge.png");
    expect(dialog.textContent).toContain("25MB");
    expect([...dialog.querySelectorAll(".comment-draft-pill")]).toHaveLength(1);
    expect(dialog.textContent).toContain("ok.png");

    // Add 21 more valid files -> total capped at 20
    const many = Array.from({ length: 21 }, (_, idx) => new File(["x"], `f${idx}.txt`, { type: "text/plain" }));
    dispatchPaste(textarea, { files: many });
    expect([...dialog.querySelectorAll(".comment-draft-pill")]).toHaveLength(20);
    expect(dialog.textContent).toContain("20");
    expect(dialog.textContent).not.toContain("f19.txt");
    expect(dialog.textContent).not.toContain("f20.txt");
  });

  it("makes zero upload calls on remove or close, revokes preview URLs, and clears drafts on reopen", async () => {
    const uploadSpy = vi.spyOn(api, "upload");
    await renderDialog();
    const textarea = getDescription();
    const f1 = new File(["a"], "one.png", { type: "image/png" });
    const f2 = new File(["b"], "two.png", { type: "image/png" });
    dispatchPaste(textarea, { files: [f1, f2] });
    expect(createdUrls).toHaveLength(2);

    // Remove first
    const removeOne = getDialog().querySelector<HTMLButtonElement>('button[aria-label="移除 one.png"]')!;
    await click(removeOne);
    expect(revokedUrls).toContain(createdUrls[0]);
    expect([...getDialog().querySelectorAll(".comment-draft-pill")]).toHaveLength(1);

    // Close dialog (kind -> null)
    await renderDialog({ kind: null });
    expect(revokedUrls).toContain(createdUrls[1]);
    expect(uploadSpy).not.toHaveBeenCalled();

    // Reopen dialog -> no stale drafts
    await renderDialog({ kind: "task" });
    expect(getDialog().querySelector(".comment-draft-bar")).toBeNull();
  });

  it("creates task, uploads all attachments, then starts workflow in strict order when startNow is checked", async () => {
    const events: string[] = [];
    vi.spyOn(api, "request").mockImplementation(async (path, init) => {
      events.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/tasks") return { task: makeTask() } as never;
      return {} as never;
    });
    vi.spyOn(api, "upload").mockImplementation(async (path, form) => {
      const file = form.get("file") as File;
      events.push(`UPLOAD ${path} ${file.name}`);
      return { attachment: makeAttachment({ id: `att_${file.name}`, filename: file.name }) } as never;
    });

    const onCreated = vi.fn();
    await renderDialog({ onCreated });
    await setInputValue(getTitleInput(), "Ship paste upload");
    dispatchPaste(getDescription(), {
      files: [
        new File(["1"], "a.png", { type: "image/png" }),
        new File(["2"], "b.txt", { type: "text/plain" }),
      ],
    });
    await submitForm();

    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments a.png",
      "UPLOAD /api/tasks/tsk_new/attachments b.txt",
      "POST /api/tasks/tsk_new/start",
    ]);
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
    expect(revokedUrls).toEqual(createdUrls);
  });

  it("uploads all attachments without calling /start when startNow is unchecked", async () => {
    const events: string[] = [];
    vi.spyOn(api, "request").mockImplementation(async (path, init) => {
      events.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/tasks") return { task: makeTask() } as never;
      return {} as never;
    });
    vi.spyOn(api, "upload").mockImplementation(async (path, form) => {
      const file = form.get("file") as File;
      events.push(`UPLOAD ${path} ${file.name}`);
      return { attachment: makeAttachment({ id: `att_${file.name}`, filename: file.name }) } as never;
    });

    const onCreated = vi.fn();
    await renderDialog({ onCreated });
    await setInputValue(getTitleInput(), "Deferred task");
    const checkbox = getDialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(checkbox);
    dispatchPaste(getDescription(), {
      files: [new File(["1"], "a.png", { type: "image/png" })],
    });
    await submitForm();

    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments a.png",
    ]);
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("preserves drafts and does not upload when POST /api/tasks fails", async () => {
    const uploadSpy = vi.spyOn(api, "upload");
    vi.spyOn(api, "request").mockRejectedValue(new ApiError(500, "error", "boom create failed"));

    await renderDialog();
    await setInputValue(getTitleInput(), "Will fail");
    dispatchPaste(getDescription(), { files: [new File(["1"], "keep.png", { type: "image/png" })] });
    await submitForm();

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(getDialog().textContent).toContain("keep.png");
    expect(getDialog().textContent).toContain("boom create failed");
  });

  it("recovers from partial upload failure without recreating task or re-uploading succeeded files", async () => {
    const events: string[] = [];
    let failSecond = true;
    vi.spyOn(api, "request").mockImplementation(async (path, init) => {
      events.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/tasks") return { task: makeTask() } as never;
      return {} as never;
    });
    vi.spyOn(api, "upload").mockImplementation(async (path, form) => {
      const file = form.get("file") as File;
      events.push(`UPLOAD ${path} ${file.name}`);
      if (file.name === "second.png" && failSecond) {
        failSecond = false;
        throw new ApiError(0, "network", "network blip");
      }
      return { attachment: makeAttachment({ id: `att_${file.name}`, filename: file.name }) } as never;
    });

    const onRefresh = vi.fn();
    const onCreated = vi.fn();
    await renderDialog({ onRefresh, onCreated });
    await setInputValue(getTitleInput(), "Partial failure");
    dispatchPaste(getDescription(), {
      files: [
        new File(["1"], "first.png", { type: "image/png" }),
        new File(["2"], "second.png", { type: "image/png" }),
      ],
    });
    await submitForm();

    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments first.png",
      "UPLOAD /api/tasks/tsk_new/attachments second.png",
    ]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();

    const dialog = getDialog();
    expect(dialog.textContent).toContain("流程尚未启动");
    expect(dialog.textContent).toContain("network blip");
    const pills = [...dialog.querySelectorAll(".comment-draft-pill")];
    expect(pills[0]!.getAttribute("data-uploaded")).toBe("true");
    expect(pills[0]!.textContent).toContain("已上传");
    expect(pills[0]!.querySelector("button.comment-draft-remove")).toBeNull();
    expect(pills[1]!.getAttribute("data-uploaded")).toBeNull();
    expect(pills[1]!.querySelector("button.comment-draft-remove")).not.toBeNull();

    const buttons = [...dialog.querySelectorAll("button[type='submit'], button[type='button']")].map((b) => b.textContent);
    expect(buttons).toContain("重试上传并启动");
    expect(buttons).toContain("打开任务");

    // Retry -> only uploads second.png then calls /start
    await submitForm();
    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments first.png",
      "UPLOAD /api/tasks/tsk_new/attachments second.png",
      "UPLOAD /api/tasks/tsk_new/attachments second.png",
      "POST /api/tasks/tsk_new/start",
    ]);
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("handles /start failure after all uploads succeed, and opens task without /start if unchecked before retry", async () => {
    const events: string[] = [];
    vi.spyOn(api, "request").mockImplementation(async (path, init) => {
      events.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/tasks") return { task: makeTask() } as never;
      if (path === "/api/tasks/tsk_new/start") throw new Error("start down");
      return {} as never;
    });
    vi.spyOn(api, "upload").mockImplementation(async (path, form) => {
      const file = form.get("file") as File;
      events.push(`UPLOAD ${path} ${file.name}`);
      return { attachment: makeAttachment({ id: `att_${file.name}`, filename: file.name }) } as never;
    });

    const onCreated = vi.fn();
    await renderDialog({ onCreated });
    await setInputValue(getTitleInput(), "Start fail");
    dispatchPaste(getDescription(), { files: [new File(["1"], "shot.png", { type: "image/png" })] });
    await submitForm();

    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments shot.png",
      "POST /api/tasks/tsk_new/start",
    ]);
    const dialog = getDialog();
    expect(dialog.querySelector('button[type="submit"]')?.textContent).toBe("重试启动流程");

    // Uncheck startNow -> single "打开任务" primary button, clicking does NOT call /start
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(checkbox);
    const openButtons = [...dialog.querySelectorAll("button")].filter((btn) => btn.textContent === "打开任务");
    expect(openButtons).toHaveLength(1);
    await submitForm();

    expect(events).toEqual([
      "POST /api/tasks",
      "UPLOAD /api/tasks/tsk_new/attachments shot.png",
      "POST /api/tasks/tsk_new/start",
    ]);
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });

  it("shows English hint and retry label when language is set to en", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    vi.spyOn(api, "request").mockResolvedValue({ task: makeTask() } as never);
    vi.spyOn(api, "upload").mockRejectedValue(new Error("upload boom"));

    await renderDialog();
    expect(getDialog().textContent).toContain("Paste or drop screenshots/files");
    await setInputValue(getTitleInput(), "EN task");
    const checkbox = getDialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await click(checkbox);
    dispatchPaste(getDescription(), { files: [new File(["1"], "shot.png", { type: "image/png" })] });
    await submitForm();

    const dialog = getDialog();
    expect(dialog.textContent).toContain("The task was created, but some attachments failed to upload.");
    expect(dialog.querySelector('button[type="submit"]')?.textContent).toBe("Retry uploading attachments");
    expect(dialog.textContent).toContain("Pending upload");
  });

  it("locks draft mutations while uploading", async () => {
    let resolveUpload!: (val: { attachment: AttachmentDto }) => void;
    vi.spyOn(api, "request").mockImplementation(async (path) => {
      if (path === "/api/tasks") return { task: makeTask() } as never;
      return {} as never;
    });
    vi.spyOn(api, "upload").mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve as (val: { attachment: AttachmentDto }) => void;
    }));

    const onClose = vi.fn();
    const onCreated = vi.fn();
    await renderDialog({ onClose, onCreated });
    await setInputValue(getTitleInput(), "In flight");
    dispatchPaste(getDescription(), { files: [new File(["1"], "lock.png", { type: "image/png" })] });

    const form = getForm();
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // While uploading: remove disabled, paste ignored
    const removeBtn = getDialog().querySelector<HTMLButtonElement>('button[aria-label="移除 lock.png"]')!;
    expect(removeBtn.disabled).toBe(true);
    dispatchPaste(getDescription(), { files: [new File(["2"], "extra.png", { type: "image/png" })] });
    expect([...getDialog().querySelectorAll(".comment-draft-pill")]).toHaveLength(1);

    await act(async () => {
      resolveUpload({ attachment: makeAttachment({ id: "att_lock", filename: "lock.png" }) });
    });
    expect(onCreated).toHaveBeenCalledWith({ taskId: "tsk_new" });
  });
});
