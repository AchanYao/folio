// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { TASK_STATUSES } from "../shared/vocab.js";

const storageKey = "folio.onboarding.v1";
const title = "Renew the library card";
const date = "2026-01-01T00:00:00.000Z";
let root: Root | undefined;

function project(id: string, name: string, isDefault = false) {
  return { id, name, summary: "", isDefault, defaultTemplateId: null, counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) };
}

function workspace({ count = 0, onlyDefault = false, demo = false, signedIn = true, firstLoad, connectionsLoad, reloadAfterCreate, startFailures = 0, host = null, setup = "created", setupGate }: {
  count?: number; onlyDefault?: boolean; demo?: boolean; signedIn?: boolean; firstLoad?: Promise<Response>; connectionsLoad?: Promise<Response>; startFailures?: number;
  reloadAfterCreate?: Promise<void>;
  host?: { connection: string; freshness: string } | null;
  setup?: "created" | "reuse" | "start-error" | "http-error" | "empty";
  setupGate?: Promise<void>;
} = {}) {
  const projects = onlyDefault
    ? [project("prj_folio_task", "folio-task", true)]
    : [project("pro_a", "Project A"), project("pro_b", "Project B")].slice(0, count);
  let projectSaved = false;
  const tasks: Array<{ id: string; title: string; projectId: string; projectName: string; workflowState: string }> = [];
  const setupBodies: unknown[] = [];
  const listedHost = host ? { ...host } : null;
  let pendingConnections = connectionsLoad;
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
    if (url === "/api/setup-task" && init?.method === "POST") {
      setupBodies.push(body);
      if (setupGate) await setupGate;
      if (setup === "http-error") return Response.json({ error: { message: "Setup rejected" } }, { status: 500 });
      if (setup === "empty") return Response.json({});
      const task = {
        id: "tsk_setup", title: "初始化", description: "", projectId: projects[0]?.id ?? "prj_folio_task",
        projectName: projects[0]?.name ?? "folio-task", workflowState: "idle", status: "backlog", priority: "none",
        acceptanceCriteria: "", nextAction: "",
        ownerType: "human", createdAt: date, updatedAt: date,
      };
      tasks.push(task);
      if (setup === "start-error") return Response.json({ task, created: true, started: false, startError: { code: "missing_cwd", message: "缺少目录" } });
      if (setup === "reuse") return Response.json({ task, created: false, started: true });
      return Response.json({ task, created: true, started: true });
    }
    if (url === "/api/connections/con_a/watch" && init?.method === "POST") {
      if (listedHost) {
        listedHost.connection = "connected";
        listedHost.freshness = "live";
      }
      return Response.json({});
    }
    if (url === "/api/connections/con_a/test" && init?.method === "POST") return Response.json({ ok: true, agentCount: 1 });
    if (url.split("?")[0] === "/api/connections") {
      if (pendingConnections) {
        const pending = pendingConnections;
        pendingConnections = undefined;
        return pending;
      }
      return Response.json({
        connections: listedHost ? [{
          id: "con_a", name: "本机", transport: "direct", place: "ws://127.0.0.1:6767/ws",
          watchEnabled: listedHost.freshness === "live", injectFolioMcp: true, systemPrompt: "", connection: listedHost.connection,
          freshness: listedHost.freshness, retrying: false, retryAttempt: 0, lastError: null, agents: [], modelCatalog: null,
        }] : [],
      });
    }
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", requests);
  const posts = () => requests.mock.calls.filter(([, init]) => init?.method === "POST");
  return { tasks, setupBodies, writes: () => posts().map(([url]) => url),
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

function hostGuide() {
  return document.querySelector<HTMLElement>('[aria-label="初始化连接"], [aria-label="Setup connection"]');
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

async function openManage() {
  if (!document.querySelector(".hz-popover.manage-pop")) {
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  }
  return document.querySelector<HTMLElement>(".hz-popover.manage-pop")!;
}

async function closeManage() {
  if (document.querySelector(".hz-popover.manage-pop")) {
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  }
}

async function clickManage(label: string) {
  await openManage();
  await click(label, document.querySelector(".hz-popover.manage-pop"));
}

async function signOut() {
  await openManage();
  await act(async () => document.querySelector<HTMLButtonElement>(".manage-utilities .sign-out")!.click());
}

async function selectLanguage(value: "zh-CN" | "en") {
  await openManage();
  const input = document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!;
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await closeManage();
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
  expect(guide()?.textContent).toContain("去连接 Paseo");
  expect(guide()?.textContent).toContain("分析历史会话");
  expect(guide()?.textContent).toContain("不读会话正文");
  expect(guide()?.textContent).toContain("不会创建或修改");
  expect(desk.writes()).toEqual([]);
});

it("hides the guide after a project is created, and saving a task does not finish it", async () => {
  const desk = workspace({ onlyDefault: true });
  await mount();
  expect(document.querySelector(".deck-wrap")?.firstElementChild).toBe(guide());
  expect(guide()?.textContent).toContain("第 1 步，共 2 步");
  await click("新建项目", document.querySelector("#overview-projects"));
  await save("name", "My first project");
  expect(location.pathname).toBe("/");
  expect(dialog()).toBeNull();
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  await click("完整表单", document.querySelector(".entry-dock"));
  await save("title", title);
  expect(desk.writes()).toEqual(["/api/projects", "/api/tasks", "/api/tasks/tsk_new/start"]);
  expect(location.pathname).toBe("/tasks/tsk_new");
  await click("台面");
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it("starts from the top bar in a multi-project demo and does not show the guide", async () => {
  const desk = workspace({ count: 2, demo: true });
  await mount();
  expect(document.querySelector(".demo-banner")).not.toBeNull();
  expect(guide()).toBeNull();
  await click("完整表单", document.querySelector(".entry-dock"));
  await select('[role="dialog"] .form-grid select', "pro_b");
  await save("title", "");
  expect(desk.writes()).toEqual([]);
  await save("title", " ");
  expect(dialog().textContent).toContain("Title rejected");
  expect(localStorage.getItem(storageKey)).toBeNull();
  await save("title", title);
  expect(desk.tasks[0]).toMatchObject({ title, projectName: "Project B", projectId: "pro_b", workflowState: "idle" });
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it.each([
  { language: "zh-CN", entry: "完整表单", button: "保存", removed: ["负责人", "验收人"], templateId: null, start: false },
  { language: "en", entry: "Full form", button: "Save", removed: ["Owner", "Reviewer"], templateId: "tpl_a", start: false },
  { language: "zh-CN", entry: "完整表单", button: "保存", removed: ["负责人", "验收人"], templateId: "tpl_a", start: true },
])("creates from $entry (template $templateId, start $start) without asking for names", async ({ language, entry, button, removed, templateId, start }) => {
  localStorage.setItem("folio.interface-language", language);
  const desk = workspace({ count: 1 });
  await mount();
  await click(entry);
  const form = dialog().querySelector<HTMLFormElement>("form")!;
  expect(form.querySelector('[name="ownerName"], [name="reviewerName"]')).toBeNull();
  const labels = [...form.querySelectorAll("label")].map((label) => label.textContent?.trim());
  for (const label of removed) expect(labels).not.toContain(label);
  if (templateId) await select('[role="dialog"] select[name="templateId"]', templateId);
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
  expect(desk.taskBody()).toEqual({ projectId: "pro_a", title, description: "", nextAction: "", acceptanceCriteria: criteria, templateId, priority: "none", taskTypeId: null, worktreeEnabled: null, worktreeBase: null });
  expect(desk.writes()).toEqual(start ? ["/api/tasks", "/api/tasks/tsk_new/start"] : ["/api/tasks"]);
  expect(desk.tasks[0]).toMatchObject({ templateId, workflowState: start ? "waiting_human" : "idle", ownerName: "Owner", reviewerName: "Owner" });
  expect(location.pathname).toBe("/tasks/tsk_new");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".detail-page")?.textContent).toContain(criteria);
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it.each(["打开任务", "重试启动流程"])("keeps the created task after a start failure, then handles %s without finishing the guide", async (recovery) => {
  const desk = workspace({ count: 1, startFailures: 1 });
  await mount();
  await click("完整表单", document.querySelector(".entry-dock"));
  await select('[role="dialog"] select[name="templateId"]', "tpl_a");
  const checkbox = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(true);
  expect(checkbox.disabled).toBe(false);
  await save("title", title);
  expect(desk.writes()).toEqual(["/api/tasks", "/api/tasks/tsk_new/start"]);
  expect(dialog().textContent).toContain("任务已建立，但没有启动流程");
  expect(location.pathname).toBe("/");
  expect(localStorage.getItem(storageKey)).toBeNull();
  expect(guide()).toBeNull();
  await click(recovery, dialog());
  expect(desk.writes()).toEqual(recovery === "打开任务"
    ? ["/api/tasks", "/api/tasks/tsk_new/start"]
    : ["/api/tasks", "/api/tasks/tsk_new/start", "/api/tasks/tsk_new/start"]);
  expect(location.pathname).toBe("/tasks/tsk_new");
  expect(desk.tasks).toHaveLength(1);
});

it.each([
  { label: "no projects", onlyDefault: false, count: 0 },
  { label: "only the default project", onlyDefault: true, count: 0 },
])("skips $label without writes; reload and sign-in do not restore the guide", async ({ onlyDefault, count }) => {
  const desk = workspace({ count, onlyDefault });
  await mount();
  await click("跳过", guide());
  expect(document.activeElement?.id).toBe("overview-inbox-heading");
  expect(guide()).toBeNull();
  expect(desk.writes()).toEqual([]);
  expect(localStorage.getItem(storageKey)).toBe("skipped");
  await mount();
  expect(guide()).toBeNull();
  await signOut();
  await click("进入 Folio");
  expect(guide()).toBeNull();
  await click("新建项目");
  await save("name", "Manual project");
  await click("完整表单");
  await save("title", title);
  expect(desk.tasks[0]?.title).toBe(title);
});

it.each(["skipped", "completed"])("honors %s from another tab without refreshing or writing it back", async (result) => {
  const desk = workspace({ onlyDefault: true });
  await mount("/tasks");
  expect(guide()).toBeNull();
  localStorage.setItem(storageKey, result);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  // The browser dispatches this event only to the other same-origin documents.
  await act(async () => {
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: result, storageArea: localStorage }));
  });
  expect(location.pathname).toBe("/tasks");
  await click("台面");
  expect(location.pathname).toBe("/");
  expect(guide()).toBeNull();
  expect(writes).not.toHaveBeenCalled();
  expect(desk.writes()).toEqual([]);
});

it.each(["/tasks", "/tasks/tsk_existing", "/templates", "/events", "/schedules", "/hosts"])("does not intercept a signed-out deep link to %s", async (path) => {
  const desk = workspace({ onlyDefault: true, signedIn: false });
  await mount(path);
  expect(guide()).toBeNull();
  expect(hostGuide()).toBeNull();
  expect(location.pathname).toBe(path);
  await click("进入 Folio");
  expect(location.pathname).toBe(path);
  expect(guide()).toBeNull();
  expect(hostGuide()).toBeNull();
  expect(dialog()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  await click("台面");
  expect(guide()?.textContent).toContain("去连接 Paseo");
  expect(hostGuide()).toBeNull();
  expect(desk.writes()).toEqual(["/api/auth/login"]);
});

it("ignores an unknown storage value and switches the guide and accessible actions without a write request", async () => {
  const desk = workspace({ onlyDefault: true });
  localStorage.setItem(storageKey, "unknown");
  await mount();
  expect(guide()?.textContent).toContain("去连接 Paseo");
  expect(guide()?.textContent).toContain("会话概览");
  expect(guide()?.textContent).toContain("工作流模板");
  expect(guide()?.textContent).toContain("不创建或修改项目");
  await selectLanguage("en");
  expect(guide()).toBeNull();
  expect(guide("Getting started")?.textContent).toContain("drafts workflow templates");
  expect(guide("Getting started")?.textContent).toContain("does not create or modify projects");
  expect(guide("Getting started")?.textContent).toContain("session overviews");
  expect(guide("Getting started")?.textContent).toContain("not the message text");
  expect(guide("Getting started")?.textContent).toContain("until you confirm");
  expect(guide("Getting started")?.textContent).toContain("Connect Paseo");
  expect(guide("Getting started")?.textContent).toContain("Skip");
  await selectLanguage("zh-CN");
  expect(guide()?.textContent).toContain("去连接 Paseo");
  expect(localStorage.getItem(storageKey)).toBe("unknown");
  expect(desk.writes()).toEqual([]);
});

it.each(["skip", "complete"])("can %s across navigation and relogin in the same page when storage throws", async (result) => {
  workspace({ onlyDefault: true, host: result === "complete" ? { connection: "connected", freshness: "live" } : null });
  for (const method of ["getItem", "setItem"] as const) {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("Storage unavailable"); });
  }
  await mount();
  if (result === "skip") await click("跳过", guide());
  else {
    await click("开始初始化", guide());
    expect(location.pathname).toBe("/tasks/tsk_setup");
    await click("台面");
  }
  expect(guide()).toBeNull();
  await signOut();
  await click("进入 Folio");
  expect(guide()).toBeNull();
});

it.each([
  { language: "zh-CN", entry: "完整表单", summary: "高级设置", next: "下一步", criteria: "验收标准" },
  { language: "en", entry: "Full form", summary: "Advanced settings", next: "Next step", criteria: "Acceptance criteria" },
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
  await click("完整表单", document.querySelector(".entry-dock"));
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
    taskTypeId: null,
    worktreeEnabled: null, worktreeBase: null,
  });
  expect(desk.taskBody()).not.toHaveProperty("ownerName");
  expect(desk.taskBody()).not.toHaveProperty("reviewerName");
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click(); });
  expect(document.querySelector(".detail-page")?.textContent).toContain("Stamp the second page");
  expect(document.querySelector(".detail-page")?.textContent).toContain("Both stamps are visible.");

  await click("返回任务");
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
  const reopened = taskForm();
  const again = advancedControl(reopened)!;
  expect(disclosureOpen(again)).toBe(false);
  expect(reopened.querySelector<HTMLInputElement>('input[name="nextAction"]')!.value).toBe("");
  expect(reopened.querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value).toBe("");
  await save("title", "Second card");
  expect(desk.writes().filter((url) => url === "/api/tasks")).toHaveLength(2);
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls.filter(([url, init]) => url === "/api/tasks" && init?.method === "POST").at(-1)?.[1]?.body))).toEqual({
    projectId: "pro_a", title: "Second card", description: "", templateId: null, nextAction: "", acceptanceCriteria: "", priority: "none", taskTypeId: null, worktreeEnabled: null, worktreeBase: null,
  });
});

it("drops an advanced draft when the new-task dialog is closed and opened again", async () => {
  workspace({ count: 1 });
  await mount();
  await click("完整表单", document.querySelector(".entry-dock"));
  const advanced = advancedControl()!;
  await toggleAdvanced(advanced);
  taskForm().querySelector<HTMLInputElement>('input[name="nextAction"]')!.value = "Keep this draft";
  taskForm().querySelector<HTMLTextAreaElement>('textarea[name="acceptanceCriteria"]')!.value = "Draft criteria";
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBeNull();
  await click("完整表单", document.querySelector(".entry-dock"));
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

it("keeps the guide hidden when the connection list has not loaded or failed", async () => {
  const connections = Promise.withResolvers<Response>();
  workspace({ onlyDefault: true, connectionsLoad: connections.promise });
  await mount();
  expect(guide()).toBeNull();
  await act(async () => connections.resolve(Response.json({ error: { message: "Hosts unavailable" } }, { status: 503 })));
  expect(document.body.textContent).toContain("Hosts unavailable");
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  await click("重试");
  expect(guide()?.textContent).toContain("去连接 Paseo");
});

it.each([
  ["idle", "none"],
  ["connecting", "none"],
  ["disconnected", "stale"],
  ["error", "stale"],
] as const)("stays on the connect step when the host is %s", async (connection, freshness) => {
  workspace({ onlyDefault: true, host: { connection, freshness } });
  await mount();
  expect(guide()?.textContent).toContain("去连接 Paseo");
  expect(guide()?.textContent).not.toContain("开始初始化");
});

it.each([
  ["connected", "stale"],
  ["idle", "live"],
] as const)("offers start when the host is %s and %s", async (connection, freshness) => {
  workspace({ onlyDefault: true, host: { connection, freshness } });
  await mount();
  expect(guide()?.textContent).toContain("第 2 步，共 2 步");
  expect(guide()?.textContent).toContain("开始初始化");
  expect(document.querySelector("#overview-projects")?.textContent).toContain("生成初始化任务");
});

it("returns from the host page into the start step only after a real connection", async () => {
  workspace({ onlyDefault: true, host: { connection: "idle", freshness: "none" } });
  await mount();
  await click("去连接 Paseo", guide());
  expect(location.pathname).toBe("/hosts");
  expect(location.search).toBe("");
  expect(hostGuide()?.textContent).toContain("测试连接");
  expect(hostGuide()?.textContent).toContain("返回总览");
  expect(hostGuide()?.querySelector("[aria-live='polite']")).not.toBeNull();
  await clickManage("流程模板");
  expect(hostGuide()).toBeNull();
  await clickManage("宿主机");
  expect(hostGuide()).toBeNull();
  await click("台面");
  expect(guide()?.textContent).toContain("去连接 Paseo");
  await click("去连接 Paseo", guide());
  await click("测试连接");
  expect(hostGuide()?.textContent).not.toContain("返回继续初始化");
  await click("连接");
  expect(hostGuide()?.textContent).toContain("返回继续初始化");
  expect(hostGuide()?.textContent).toContain("Paseo 已连接");
  await selectLanguage("en");
  expect(hostGuide()?.textContent).toContain("Return to start setup");
  await selectLanguage("zh-CN");
  await click("返回继续初始化", hostGuide());
  expect(location.pathname).toBe("/");
  expect(hostGuide()).toBeNull();
  expect(guide()?.textContent).toContain("开始初始化");
  await clickManage("宿主机");
  expect(location.pathname).toBe("/hosts");
  expect(hostGuide()).toBeNull();
});

it("follows the browser back to the start step without a host banner on a direct visit", async () => {
  workspace({ onlyDefault: true, host: { connection: "idle", freshness: "none" } });
  await mount("/hosts");
  expect(hostGuide()).toBeNull();
  expect(guide()).toBeNull();
  await click("台面");
  expect(guide()?.textContent).toContain("去连接 Paseo");
  await click("去连接 Paseo", guide());
  expect(hostGuide()?.textContent).toContain("返回总览");
  await click("连接");
  expect(hostGuide()?.textContent).toContain("返回继续初始化");
  await act(async () => history.back());
  expect(location.pathname).toBe("/");
  expect(guide()?.textContent).toContain("开始初始化");
  expect(hostGuide()).toBeNull();
});

it("starts one setup task and opens it, including a second click and an existing task", async () => {
  const gate = Promise.withResolvers<void>();
  const desk = workspace({ onlyDefault: true, host: { connection: "connected", freshness: "live" }, setupGate: gate.promise });
  await mount();
  const start = () => [...guide()!.querySelectorAll("button")].find((item) => item.textContent?.includes("开始"));
  await act(async () => start()?.click());
  await act(async () => start()?.click());
  expect(desk.setupBodies).toEqual([{ autoStart: true }]);
  expect(start()?.textContent).toBe("正在开始…");
  expect(start()?.disabled).toBe(true);
  expect([...document.querySelectorAll<HTMLButtonElement>("#overview-projects button")].find((button) => button.textContent?.trim() === "生成初始化任务")?.disabled).toBe(true);
  await act(async () => gate.resolve());
  expect(location.pathname).toBe("/tasks/tsk_setup");
  expect(localStorage.getItem(storageKey)).toBe("completed");
  await click("台面");
  expect(guide()).toBeNull();
});

it("reuses an unfinished setup task and still finishes the guide", async () => {
  const desk = workspace({ onlyDefault: true, host: { connection: "connected", freshness: "live" }, setup: "reuse" });
  await mount();
  await click("开始初始化", guide());
  expect(desk.setupBodies).toEqual([{ autoStart: true }]);
  expect(document.querySelector(".feedback")?.textContent).toContain("已有未完成的初始化任务");
  expect(location.pathname).toBe("/tasks/tsk_setup");
  expect(localStorage.getItem(storageKey)).toBe("completed");
});

it("opens the setup task and explains why it did not start", async () => {
  workspace({ onlyDefault: true, host: { connection: "connected", freshness: "live" }, setup: "start-error" });
  await mount();
  await click("开始初始化", guide());
  expect(document.querySelector(".feedback")?.textContent).toContain("任务已建立，但没有启动流程");
  expect(document.querySelector(".feedback")?.textContent).toContain("缺少目录");
  expect(location.pathname).toBe("/tasks/tsk_setup");
  expect(localStorage.getItem(storageKey)).toBe("completed");
});

it.each(["http-error", "empty"] as const)("keeps the guide when setup %s does not return a task", async (setup) => {
  const desk = workspace({ onlyDefault: true, host: { connection: "connected", freshness: "live" }, setup });
  await mount();
  await click("开始初始化", guide());
  expect(location.pathname).toBe("/");
  expect(guide()?.textContent).toContain("开始初始化");
  expect(localStorage.getItem(storageKey)).toBeNull();
  expect(desk.setupBodies).toEqual([{ autoStart: true }]);
  expect(document.querySelector(".feedback")?.textContent).toMatch(/Setup rejected|请求失败/);
});
