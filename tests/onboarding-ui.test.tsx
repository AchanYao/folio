// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { TASK_STATUSES } from "../shared/types.js";

const storageKey = "folio.onboarding.v1";
const projectAction = "创建项目";
const taskAction = "创建第一张任务";
const title = "Renew the library card";
const date = "2026-01-01T00:00:00.000Z";
let root: Root | undefined;

function project(id: string, name: string) {
  return { id, name, summary: "", defaultTemplateId: null, maxConcurrency: 0,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) };
}

function workspace({ count = 0, demo = false, signedIn = true, firstLoad, reloadAfterCreate, startFailures = 0 }: {
  count?: number; demo?: boolean; signedIn?: boolean; firstLoad?: Promise<Response>; startFailures?: number;
  reloadAfterCreate?: Promise<void>;
} = {}) {
  const projects = [project("pro_a", "Project A"), project("pro_b", "Project B")].slice(0, count);
  let projectSaved = false;
  const tasks: Array<{ id: string; title: string; projectId: string; projectName: string; workflowState: string }> = [];
  const requests = vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (url === "/api/meta") return Response.json({ demo });
    if (url === "/api/auth/login") signedIn = true;
    if (!signedIn) return Response.json({}, { status: 401 });
    if (url === "/api/auth/me" || url === "/api/auth/login") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/auth/logout") {
      signedIn = false;
      return Response.json({});
    }
    if (url === "/api/projects") {
      if (init?.method === "POST") {
        const created = project("pro_new", body.name);
        projects.unshift(created);
        projectSaved = true;
        return Response.json({ project: created }, { status: 201 });
      }
      if (firstLoad) {
        const pending = firstLoad;
        firstLoad = undefined;
        return pending;
      }
      if (projectSaved) await reloadAfterCreate;
      return Response.json({ projects });
    }
    if (url === "/api/tasks" && init?.method === "POST") {
      if (!body.title.trim()) return Response.json({ error: { message: "Title rejected" } }, { status: 400 });
      const task = { ownerName: "Owner", reviewerName: "Owner", ...body, id: "tsk_new", projectName: projects.find((item) => item.id === body.projectId)?.name,
        workflowState: "idle", status: "backlog", ownerType: "human", createdAt: date, updatedAt: date };
      tasks.push(task);
      return Response.json({ task }, { status: 201 });
    }
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks });
    if (url === "/api/tasks/tsk_new/start" && init?.method === "POST") {
      if (startFailures > 0) {
        startFailures -= 1;
        return Response.json({ error: { message: "Start rejected" } }, { status: 409 });
      }
      tasks[0].workflowState = "waiting_human";
      return Response.json({ task: tasks[0] });
    }
    if (url.startsWith("/api/tasks/")) {
      const task = tasks.find((item) => url === `/api/tasks/${item.id}`);
      return task ? Response.json({ task, runs: [], stages: [], activity: [], comments: [], attachments: [], artifacts: [], links: [] })
        : Response.json({ error: { message: "Task not found" } }, { status: 404 });
    }
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/event-sources") return Response.json({ sources: [] });
    if (url.startsWith("/api/events?")) return Response.json({ events: [] });
    if (url === "/api/schedules") return Response.json({ hosts: [] });
    if (url === "/api/templates") return Response.json({ templates: [{ id: "tpl_a", name: "Template A", stages: [] }] });
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", requests);
  const posts = () => requests.mock.calls.filter(([, init]) => init?.method === "POST");
  return { tasks, writes: () => posts().map(([url]) => url),
    taskBody: () => JSON.parse(String(posts().find(([url]) => url === "/api/tasks")?.[1]?.body)) };
}

async function mount(path = "/") {
  await act(async () => root?.unmount());
  history.replaceState(null, "", path);
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
}

function guide(name = "新手引导") {
  return document.querySelector<HTMLElement>(`[role="region"][aria-label="${name}"], section[aria-label="${name}"]`);
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

async function click(label: string, area: ParentNode | null = document) {
  const button = [...area?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((item) =>
    item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

async function select(selector: string, value: string) {
  const input = document.querySelector<HTMLSelectElement>(selector)!;
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(input.value).toBe(value);
}

async function save(field: string, value: string) {
  dialog().querySelector<HTMLInputElement>(`input[name="${field}"]`)!.value = value;
  await click("保存", dialog());
}

function taskForm() {
  return dialog().querySelector<HTMLFormElement>("form")!;
}

function advancedControl(form: ParentNode = taskForm()) {
  return [...form.querySelectorAll<HTMLElement>("summary, button")].find((item) => {
    const label = item.textContent?.trim();
    return label === "高级设置" || label === "Advanced settings";
  });
}

function disclosureOpen(control: HTMLElement) {
  if (control.tagName === "SUMMARY") return (control.parentElement as HTMLDetailsElement | null)?.open === true;
  return control.getAttribute("aria-expanded") === "true";
}

/** Closed details and hidden subtrees stay out of sequential focus, including in browsers. */
function excludedFromTabOrder(control: HTMLElement) {
  for (let node: HTMLElement | null = control; node; node = node.parentElement) {
    if (node.hidden) return true;
    if (node.tagName === "DETAILS" && !(node as HTMLDetailsElement).open) {
      return !node.querySelector(":scope > summary")?.contains(control);
    }
  }
  return false;
}

async function toggleAdvanced(control: HTMLElement) {
  await act(async () => control.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("keeps the guide absent until the first successful project list, including on failure", async () => {
  const first = Promise.withResolvers<Response>();
  const desk = workspace({ firstLoad: first.promise });
  await mount();
  expect(guide()).toBeNull();
  await act(async () => first.resolve(Response.json({ error: { message: "Projects unavailable" } }, { status: 503 })));
  expect(document.body.textContent).toContain("Projects unavailable");
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  await click("重试");
  expect(guide()?.textContent).toContain("当前没有项目");
  expect(desk.writes()).toEqual([]);
});

it.each(["guide", "topbar"])("continues after the first project from the %s, and only finishes after task save", async (trigger) => {
  const reload = Promise.withResolvers<void>();
  const desk = workspace({ reloadAfterCreate: reload.promise });
  await mount();
  expect(document.querySelector(".page-wrap")?.firstElementChild).toBe(guide());
  expect(guide()?.textContent).toContain("当前没有项目");
  await click(trigger === "guide" ? projectAction : "新建项目", trigger === "guide" ? guide() : document.querySelector(".topbar"));
  await save("name", "My first project");
  expect(location.pathname).toBe("/");
  expect(dialog()).toBeNull();
  expect(guide()?.textContent).toContain(taskAction);
  expect(localStorage.getItem(storageKey)).toBeNull();
  expect(document.querySelector<HTMLButtonElement>(".topbar-actions button:nth-child(2)")?.disabled).toBe(false);
  await click(taskAction, guide());
  expect(dialog().querySelector<HTMLSelectElement>("select:not(.language-select)")?.value).toBe("pro_new");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();
  await act(async () => reload.resolve());
  await mount();
  await click(taskAction, guide());
  const created = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(created.checked).toBe(false);
  expect(created.disabled).toBe(true);
  expect(dialog().textContent).toContain("不立即启动时，将在真正启动时按最新模板绑定流程。");
  await save("title", title);
  expect(desk.writes()).toEqual(["/api/projects", "/api/tasks"]);
  expect(desk.tasks[0]).toMatchObject({ title, projectId: "pro_new", workflowState: "idle" });
  expect(location.pathname).toBe("/tasks/tsk_new");
  expect(document.querySelector(".detail-page")?.textContent).toContain(title);
  expect(document.querySelector(".detail-page")?.textContent).toContain("My first project");
  expect(localStorage.getItem(storageKey)).toBe("completed");
  await click("返回任务");
  expect(document.querySelector(".task-card")?.textContent).toContain(title);
  await click("总览");
  await mount();
  expect(guide()).toBeNull();
});

it("starts at task creation in a multi-project demo and lets the user choose a different project", async () => {
  const desk = workspace({ count: 2, demo: true });
  await mount();
  expect(guide()?.textContent).toContain("无需配置 Agent 或启动流程");
  expect(guide()?.textContent).not.toContain(projectAction);
  await click(taskAction, guide());
  await select('[role="dialog"] .form-grid select', "pro_b");
  await save("title", "");
  expect(desk.writes()).toEqual([]);
  await save("title", " ");
  expect(dialog().textContent).toContain("Title rejected");
  expect(localStorage.getItem(storageKey)).toBeNull();
  await mount();
  await click(taskAction, guide());
  await select('[role="dialog"] .form-grid select', "pro_b");
  await save("title", title);
  expect(desk.tasks[0]).toMatchObject({ title, projectName: "Project B", projectId: "pro_b", workflowState: "idle" });
  expect(desk.writes()).toEqual(["/api/tasks", "/api/tasks"]);
  expect(localStorage.getItem(storageKey)).toBe("completed");
});

it.each([
  { language: "zh-CN", entry: "创建第一张任务", button: "保存", removed: ["负责人", "验收人"], templateId: null, start: false },
  { language: "en", entry: "New task", button: "Save", removed: ["Owner", "Reviewer"], templateId: "tpl_a", start: false },
  { language: "en", entry: "Create your first task", button: "Save", removed: ["Owner", "Reviewer"], templateId: "tpl_a", start: true },
])("creates from $entry (template $templateId, start $start) without asking for names", async ({ language, entry, button, removed, templateId, start }) => {
  localStorage.setItem("folio.interface-language", language);
  const desk = workspace({ count: 1 });
  await mount();
  await click(entry);
  const form = dialog().querySelector<HTMLFormElement>("form")!;
  expect(form.querySelector('[name="ownerName"], [name="reviewerName"]')).toBeNull();
  const labels = [...form.querySelectorAll("label")].map((label) => label.textContent?.trim());
  for (const label of removed) expect(labels).not.toContain(label);
  if (templateId) await select('[role="dialog"] .form-grid .field:nth-of-type(2) select', templateId);
  const checkbox = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.disabled).toBe(!templateId);
  expect(checkbox.checked).toBe(Boolean(templateId));
  if (templateId && !start) {
    await act(async () => checkbox.click());
    expect(checkbox.checked).toBe(false);
  }
  const criteria = "Scan both pages; verify the second stamp.";
  const advanced = advancedControl(form);
  expect(advanced, "advanced settings").toBeDefined();
  expect(disclosureOpen(advanced!)).toBe(false);
  await toggleAdvanced(advanced!);
  form.querySelector<HTMLInputElement>('input[name="title"]')!.value = title;
  form.querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value = criteria;
  await click(button, form);
  expect(desk.taskBody()).toEqual({ projectId: "pro_a", title, description: "", nextAction: "", acceptanceCriteria: criteria, templateId, priority: "none", worktreeEnabled: null, worktreeBase: null });
  expect(desk.writes()).toEqual(start ? ["/api/tasks", "/api/tasks/tsk_new/start"] : ["/api/tasks"]);
  expect(desk.tasks[0]).toMatchObject({ templateId, workflowState: start ? "waiting_human" : "idle", ownerName: "Owner", reviewerName: "Owner" });
  expect(location.pathname).toBe("/tasks/tsk_new");
  expect(document.querySelector(".detail-page")?.textContent).toContain(criteria);
  expect(localStorage.getItem(storageKey)).toBe("completed");
});

it.each(["打开任务", "重试启动流程"])("finishes onboarding on save after a start failure, then handles %s", async (recovery) => {
  const desk = workspace({ count: 1, startFailures: 1 });
  await mount();
  await click("新建任务", document.querySelector(".topbar"));
  await select('[role="dialog"] .form-grid .field:nth-of-type(2) select', "tpl_a");
  const checkbox = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(false);
  await save("title", title);
  expect(desk.writes()).toEqual(["/api/tasks", "/api/tasks/tsk_new/start"]);
  expect(dialog().textContent).toContain("任务已建立，但没有启动流程");
  expect(location.pathname).toBe("/");
  expect(localStorage.getItem(storageKey)).toBe("completed");
  expect(guide()).toBeNull();
  await click(recovery, dialog());
  expect(desk.writes()).toEqual(recovery === "打开任务"
    ? ["/api/tasks", "/api/tasks/tsk_new/start"]
    : ["/api/tasks", "/api/tasks/tsk_new/start", "/api/tasks/tsk_new/start"]);
  expect(location.pathname).toBe("/tasks/tsk_new");
  expect(desk.tasks).toHaveLength(1);
});

it.each([0, 2])("skips a workspace with %i projects without writes; reload and sign-in do not restore the guide", async (count) => {
  const desk = workspace({ count });
  await mount();
  await click("跳过", guide());
  expect(guide()).toBeNull();
  expect(desk.writes()).toEqual([]);
  expect(localStorage.getItem(storageKey)).toBe("skipped");
  await mount();
  expect(guide()).toBeNull();
  await click("退出");
  await click("进入 Folio");
  expect(guide()).toBeNull();
  await click("新建项目");
  await save("name", "Manual project");
  await click("新建任务");
  await save("title", title);
  expect(desk.tasks[0]?.title).toBe(title);
});

it.each(["skipped", "completed"])("honors %s from another tab without refreshing or writing it back", async (result) => {
  const desk = workspace({ count: 1 });
  await mount("/tasks");
  expect(guide()).toBeNull();
  localStorage.setItem(storageKey, result);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  // The browser dispatches this event only to the other same-origin documents.
  await act(async () => {
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: result, storageArea: localStorage }));
  });
  expect(location.pathname).toBe("/tasks");
  await click("总览");
  expect(location.pathname).toBe("/");
  expect(guide()).toBeNull();
  expect(writes).not.toHaveBeenCalled();
  expect(desk.writes()).toEqual([]);
});

it.each(["/tasks", "/tasks/tsk_existing", "/templates", "/events", "/schedules", "/hosts"])("does not intercept a signed-out deep link to %s", async (path) => {
  const desk = workspace({ count: 1, signedIn: false });
  await mount(path);
  expect(guide()).toBeNull();
  expect(location.pathname).toBe(path);
  await click("进入 Folio");
  expect(location.pathname).toBe(path);
  expect(guide()).toBeNull();
  expect(dialog()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  await click("总览");
  expect(guide()?.textContent).toContain(taskAction);
  expect(desk.writes()).toEqual(["/api/auth/login"]);
});

it("ignores an unknown storage value and switches the guide and accessible actions without a write request", async () => {
  const desk = workspace({ count: 1 });
  localStorage.setItem(storageKey, "unknown");
  await mount();
  expect(guide()?.textContent).toContain(taskAction);
  await select(".topbar .language-select", "en");
  expect(guide()).toBeNull();
  expect(guide("Getting started")?.textContent).toContain("without setting up an Agent or starting a workflow");
  expect(guide("Getting started")?.textContent).toContain("Skip");
  await select(".topbar .language-select", "zh-CN");
  expect(guide()?.textContent).toContain(taskAction);
  expect(localStorage.getItem(storageKey)).toBe("unknown");
  expect(desk.writes()).toEqual([]);
});

it.each(["skip", "complete"])("can %s across navigation and relogin in the same page when storage throws", async (result) => {
  workspace({ count: 1 });
  for (const method of ["getItem", "setItem"] as const) {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("Storage unavailable"); });
  }
  await mount();
  if (result === "skip") await click("跳过", guide());
  else {
    await click(taskAction, guide());
    await save("title", title);
    expect(location.pathname).toBe("/tasks/tsk_new");
    await click("总览");
  }
  expect(guide()).toBeNull();
  await click("退出");
  await click("进入 Folio");
  expect(guide()).toBeNull();
});

it.each([
  { language: "zh-CN", entry: "新建任务", summary: "高级设置", next: "下一步", criteria: "验收标准" },
  { language: "zh-CN", entry: "创建第一张任务", summary: "高级设置", next: "下一步", criteria: "验收标准" },
  { language: "en", entry: "New task", summary: "Advanced settings", next: "Next step", criteria: "Acceptance criteria" },
  { language: "en", entry: "Create your first task", summary: "Advanced settings", next: "Next step", criteria: "Acceptance criteria" },
])("hides next step and acceptance criteria behind $summary when opening from $entry", async ({ language, entry, summary, next, criteria }) => {
  localStorage.setItem("folio.interface-language", language);
  workspace({ count: 1 });
  await mount();
  await click(entry);
  const form = taskForm();
  const advanced = advancedControl(form)!;
  expect(advanced.textContent?.trim()).toBe(summary);
  expect(disclosureOpen(advanced)).toBe(false);
  const baseLabel = language === "en" ? "Worktree base branch" : "worktree 基线分支";
  const modeLabel = language === "en" ? "Worktree" : "worktree";
  const projectLabel = language === "en" ? "Project" : "项目";
  const templateLabel = language === "en" ? "Workflow template" : "流程模板";
  expect(form.querySelector(`select[aria-label="${modeLabel}"]`)).toBeNull();
  const projectSelect = form.querySelector(`select[aria-label="${projectLabel}"]`)!;
  const templateSelect = form.querySelector(`select[aria-label="${templateLabel}"]`)!;
  const startBox = form.querySelector('input[type="checkbox"]')!;
  const titleInput = form.querySelector('input[name="title"]')!;
  const description = form.querySelector('textarea[name="description"]')!;
  const base = form.querySelector(`select[aria-label="${baseLabel}"]`)!;
  expect(base.closest("details")).toBeNull();
  for (const [earlier, later] of [
    [projectSelect, templateSelect],
    [templateSelect, startBox],
    [startBox, titleInput],
    [titleInput, description],
    [description, base],
    [base, advanced],
  ] as const) {
    expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(["SUMMARY", "BUTTON"]).toContain(advanced.tagName);
  for (const name of ["nextAction", "acceptanceCriteria"]) {
    const field = form.querySelector<HTMLElement>(`[name="${name}"]`)!;
    expect(excludedFromTabOrder(field)).toBe(true);
  }
  for (const selector of ['[aria-label]', 'input[name="title"]', 'textarea[name="description"]', 'input[type="checkbox"]', 'button[type="submit"]']) {
    for (const field of form.querySelectorAll<HTMLElement>(selector)) {
      if (field === advanced) continue;
      if (field.closest("details, [hidden]")) continue;
      expect(excludedFromTabOrder(field)).toBe(false);
    }
  }
  expect(form.querySelector('[name="ownerName"], [name="reviewerName"]')).toBeNull();
  expect(form.textContent).not.toContain(language === "en" ? "Owner" : "负责人");
  expect(form.textContent).not.toContain(language === "en" ? "Reviewer" : "验收人");
  await toggleAdvanced(advanced);
  expect(disclosureOpen(advanced)).toBe(true);
  expect(form.querySelector(`[name="nextAction"]`)?.closest("label")?.textContent).toContain(next);
  expect(form.querySelector(`[name="acceptanceCriteria"]`)?.closest("label")?.textContent).toContain(criteria);
  expect(excludedFromTabOrder(form.querySelector<HTMLElement>('[name="nextAction"]')!)).toBe(false);
  await toggleAdvanced(advanced);
  expect(disclosureOpen(advanced)).toBe(false);
  expect(excludedFromTabOrder(form.querySelector<HTMLElement>('[name="acceptanceCriteria"]')!)).toBe(true);
});

it("submits advanced values after collapsing them again, and empty strings when left closed", async () => {
  const desk = workspace({ count: 1 });
  await mount();
  await click("新建任务", document.querySelector(".topbar"));
  const form = taskForm();
  const advanced = advancedControl(form)!;
  await toggleAdvanced(advanced);
  form.querySelector<HTMLInputElement>('input[name="nextAction"]')!.value = "Stamp the second page";
  form.querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value = "Both stamps are visible.";
  await toggleAdvanced(advanced);
  expect(disclosureOpen(advanced)).toBe(false);
  expect(form.querySelector<HTMLInputElement>('input[name="nextAction"]')!.value).toBe("Stamp the second page");
  expect(form.querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value).toBe("Both stamps are visible.");
  await save("title", title);
  expect(desk.taskBody()).toEqual({
    projectId: "pro_a", title, description: "", templateId: null,
    nextAction: "Stamp the second page", acceptanceCriteria: "Both stamps are visible.",
    priority: "none",
    worktreeEnabled: null, worktreeBase: null,
  });
  expect(desk.taskBody()).not.toHaveProperty("ownerName");
  expect(desk.taskBody()).not.toHaveProperty("reviewerName");
  expect(document.querySelector(".detail-page")?.textContent).toContain("Stamp the second page");
  expect(document.querySelector(".detail-page")?.textContent).toContain("Both stamps are visible.");

  await click("返回任务");
  await click("新建任务", document.querySelector(".topbar"));
  const reopened = taskForm();
  const again = advancedControl(reopened)!;
  expect(disclosureOpen(again)).toBe(false);
  expect(reopened.querySelector<HTMLInputElement>('input[name="nextAction"]')!.value).toBe("");
  expect(reopened.querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value).toBe("");
  await save("title", "Second card");
  expect(desk.writes().filter((url) => url === "/api/tasks")).toHaveLength(2);
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls.filter(([url, init]) => url === "/api/tasks" && init?.method === "POST").at(-1)?.[1]?.body))).toEqual({
    projectId: "pro_a", title: "Second card", description: "", templateId: null, nextAction: "", acceptanceCriteria: "", priority: "none", worktreeEnabled: null, worktreeBase: null,
  });
});

it("drops an advanced draft when the new-task dialog is closed and opened again", async () => {
  workspace({ count: 1 });
  await mount();
  await click("新建任务", document.querySelector(".topbar"));
  const advanced = advancedControl()!;
  await toggleAdvanced(advanced);
  taskForm().querySelector<HTMLInputElement>('input[name="nextAction"]')!.value = "Keep this draft";
  taskForm().querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value = "Draft criteria";
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();
  await click("创建第一张任务", guide());
  const reopened = advancedControl()!;
  expect(disclosureOpen(reopened)).toBe(false);
  expect(taskForm().querySelector<HTMLInputElement>('input[name="nextAction"]')!.value).toBe("");
  expect(taskForm().querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value).toBe("");
  expect(excludedFromTabOrder(taskForm().querySelector<HTMLElement>('[name="nextAction"]')!)).toBe(true);
});

it("leaves the new-project dialog without the task advanced settings", async () => {
  workspace({ count: 0 });
  await mount();
  await click("新建项目");
  const form = taskForm();
  expect(advancedControl(form)).toBeUndefined();
  expect(form.querySelector('[name="nextAction"], [name="acceptanceCriteria"], [name="ownerName"], [name="reviewerName"]')).toBeNull();
  expect(form.querySelector('input[name="name"]')).not.toBeNull();
});
