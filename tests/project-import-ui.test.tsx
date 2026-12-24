// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { ApiError } from "../client/src/lib/api.js";
import { TASK_STATUSES } from "../shared/vocab.js";

const date = "2026-01-01T00:00:00.000Z";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("imports the selected host project once from the overview projects section, without using a typed draft", async () => {
  const desk = workspace();
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  expect(dialog().textContent).toContain("没有选择宿主机时不能导入");
  expect(button("导入", dialog())).toBeUndefined();
  await pressEscape();

  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  expect(dialog().textContent).toContain("Folio");
  expect(dialog().textContent).toContain("/hosts/a/folio");
  expect(dialog().textContent).toContain("/hosts/a/other");
  expect(nameInput().value).toBe("");
  nameInput().value = "手写草稿";
  cwdInput().value = "/tmp/edited";
  await click("导入", dialog());
  expect(desk.projectPosts()).toEqual([]);

  await chooseProject("/hosts/a/folio");
  expect(nameInput().value).toBe("手写草稿");
  expect(desk.projectPosts()).toEqual([]);
  await click("导入", dialog());
  expect(desk.projectPosts()).toEqual([{
    importPaseo: true,
    name: "Folio",
    defaultConnectionId: "con_a",
    defaultCwd: "/hosts/a/folio",
  }]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector("#overview-projects")?.textContent).toContain("Folio");

  await click("新建任务", document.querySelector(".topbar"));
  expect(dialog().textContent).toContain("Folio");
  await saveTask("记一笔");
  expect(desk.taskPosts()).toEqual([expect.objectContaining({ projectId: "prj_imported", title: "记一笔" })]);
  expect(desk.writes().filter((path) => path.endsWith("/start"))).toEqual([]);
});

it("does not import the previous host when its catalog returns late", async () => {
  const slowGate = Promise.withResolvers<Catalog>();
  const desk = workspace({
    catalogs: {
      con_a: slowGate.promise,
      con_b: { projects: [{ id: "b", name: "Folio", rootPath: "/hosts/b/folio" }] },
    },
  });
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  expect(dialog().textContent).toContain("正在读取这台宿主机的项目");
  expect(dialog().textContent).not.toContain("/hosts/a/folio");
  await chooseHost("con_b");
  expect(dialog().textContent).toContain("/hosts/b/folio");
  expect(dialog().textContent).not.toContain("/hosts/a/folio");
  await act(async () => {
    slowGate.resolve({ projects: [{ id: "a", name: "Folio", rootPath: "/hosts/a/folio" }] });
  });
  expect(dialog().textContent).toContain("/hosts/b/folio");
  expect(dialog().textContent).not.toContain("/hosts/a/folio");
  expect(button("导入", dialog())?.disabled).toBe(true);
  expect(desk.projectPosts()).toEqual([]);
  await chooseProject("/hosts/b/folio");
  await click("导入", dialog());
  expect(desk.projectPosts()).toEqual([expect.objectContaining({
    defaultConnectionId: "con_b",
    defaultCwd: "/hosts/b/folio",
    name: "Folio",
  })]);
});

it("creates nothing while browsing, switching, cancelling, or double-clicking import", async () => {
  const importGate = Promise.withResolvers<{ project: ListedProject }>();
  const desk = workspace({ importResult: importGate.promise });
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  await chooseProject("/hosts/a/other");
  await chooseHost("con_b");
  await chooseProject("/hosts/b/folio");
  await pressEscape();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(desk.projectPosts()).toEqual([]);

  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  await chooseProject("/hosts/a/folio");
  const importButton = button("导入", dialog())!;
  await act(async () => importButton.click());
  await act(async () => importButton.click());
  expect(desk.projectPosts()).toHaveLength(1);
  await act(async () => {
    importGate.resolve({ project: projectDto({ name: "Folio", defaultConnectionId: "con_a", defaultCwd: "/hosts/a/folio" }) });
  });
  expect(desk.projects.map((item) => item.name)).toEqual(["Folio"]);
});

it("explains an empty catalog, a read failure, a save failure, and an existing root, then allows a retry", async () => {
  const desk = workspace({
    catalogs: {
      con_a: new ApiError(502, "paseo_unavailable", { "zh-CN": "暂时读不到这台 Paseo 的目录。", en: "Could not read this Paseo's directory right now." }),
      con_empty: { projects: [] },
    },
  });
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_empty");
  expect(dialog().textContent).toContain("这台宿主机没有可导入的项目");
  expect(button("导入", dialog())).toBeUndefined();
  expect(desk.projectPosts()).toEqual([]);

  await chooseHost("con_a");
  expect(dialog().textContent).toContain("暂时读不到这台 Paseo 的目录。");
  desk.catalogs.con_a = { projects: [{ id: "a", name: "Folio", rootPath: "/hosts/a/folio" }] };
  await click("重试", dialog());
  expect(dialog().textContent).toContain("/hosts/a/folio");
  await chooseProject("/hosts/a/folio");

  desk.importFailure = new ApiError(500, "internal", { "zh-CN": "保存失败，请重试。", en: "Save failed. Try again." });
  nameInput().value = "手写草稿";
  await click("导入", dialog());
  expect(dialog().textContent).toContain("保存失败，请重试。");
  expect(nameInput().value).toBe("手写草稿");
  expect(desk.projects).toEqual([]);

  desk.importFailure = new ApiError(409, "project_root_taken", {
    "zh-CN": "这台宿主机上已有使用该根目录的项目，没有新增或覆盖。",
    en: "This host already has a project with that root directory. Nothing was added or overwritten.",
  });
  await click("导入", dialog());
  expect(dialog().textContent).toContain("没有新增或覆盖");
  expect(desk.projects).toEqual([]);

  desk.importFailure = null;
  await click("导入", dialog());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(desk.projects.map((item) => item.defaultCwd)).toEqual(["/hosts/a/folio"]);
});

it("keeps the manual form when the catalog name or root cannot be imported", async () => {
  const longName = "名".repeat(81);
  const desk = workspace({
    catalogs: {
      con_a: { projects: [{ id: "long", name: longName, rootPath: "/hosts/a/folio" }, { id: "blank", name: "  ", rootPath: "/hosts/a/blank" }] },
    },
  });
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  await chooseProject("/hosts/a/folio");
  await click("导入", dialog());
  expect(dialog().textContent).toContain("项目名超过 80 个字符，没有导入");
  expect(desk.projectPosts()).toEqual([]);
  await chooseProject("/hosts/a/blank");
  await click("导入", dialog());
  expect(dialog().textContent).toContain("没有可用名称，没有导入");
  expect(desk.projectPosts()).toEqual([]);

  nameInput().value = "手工缩短";
  cwdInput().value = "/hosts/a/folio";
  await click("保存", dialog());
  expect(desk.projectPosts()).toEqual([{
    name: "手工缩短",
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: "con_a",
    defaultCwd: "/hosts/a/folio",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    worktreeBase: null,
    worktreeEnabled: true,
    maxConcurrency: 0,
  }]);
});

it("offers the same import action in English", async () => {
  localStorage.setItem("folio.interface-language", "en");
  workspace();
  await mount();
  await click("New project", document.querySelector("#overview-projects"));
  expect(dialog().textContent).toContain("Choose a host to import");
  await chooseHost("con_a");
  expect(dialog().textContent).toContain("/hosts/a/folio");
  expect(button("Import", dialog())).toBeTruthy();
});

it("uses live catalog providers in the new-project model candidates editor", async () => {
  const desk = workspace({
    catalogs: {
      con_a: {
        projects: [{ id: "a", name: "Folio", rootPath: "/hosts/a/folio" }],
        providers: [{
          id: "omp",
          modes: [{ id: "unattended", label: "Unattended", isUnattended: true }],
          models: [{
            id: "live-model",
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "max", label: "Max" }],
          }],
        }],
      },
    },
  });
  await mount();
  await click("新建项目", document.querySelector("#overview-projects"));
  await chooseHost("con_a");
  await click("添加模型候选", dialog());
  const model = () => dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 1"]')!;
  await vi.waitFor(() => expect([...model().options].map((item) => item.textContent)).toEqual([
    "选择模型", "甲: omp/live-model",
  ]));
  const option = [...model().options].find((item) => item.textContent === "甲: omp/live-model")!;
  await act(async () => {
    model().value = option.value;
    model().dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 模式"]')?.value).toBe("unattended");
  expect(dialog().querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 思考等级"]')?.value).toBe("max");
  nameInput().value = "Live model project";
  cwdInput().value = "/hosts/a/folio";
  await click("保存", dialog());
  expect(desk.projectPosts()).toEqual([expect.objectContaining({
    name: "Live model project",
    defaultConnectionId: "con_a",
    defaultCwd: "/hosts/a/folio",
    defaultModelCandidates: [{ provider: "omp/live-model", modeId: "unattended", thinkingOptionId: "max" }],
  })]);
});

type Catalog = {
  projects: Array<{ id: string; name: string; rootPath: string }>;
  providers?: Array<{
    id: string;
    modes: Array<{ id: string; label?: string; isUnattended?: boolean }>;
    models: Array<{ id: string; thinkingOptions?: Array<{ id: string; label: string }> }>;
  }>;
  workspaces?: Array<{ id?: string; cwd: string; title?: string | null }>;
};
type ProjectBody = Record<string, unknown>;

type ListedProject = {
  id: string;
  name: string;
  summary: string;
  defaultTemplateId: null;
  defaultConnectionId: string | null;
  defaultCwd: string;
  maxConcurrency: number;
  schedulingPolicy: string;
  worktreeBase: null;
  worktreeEnabled: boolean;
  createdAt: string;
  updatedAt: string;
  counts: Record<string, number>;
};

function projectDto(body: ProjectBody): ListedProject {
  return {
    id: "prj_imported",
    name: String(body.name ?? ""),
    summary: String(body.summary ?? ""),
    defaultTemplateId: null,
    defaultConnectionId: typeof body.defaultConnectionId === "string" ? body.defaultConnectionId : null,
    defaultCwd: String(body.defaultCwd ?? ""),
    maxConcurrency: 0,
    schedulingPolicy: "continue_current",
    worktreeBase: null,
    worktreeEnabled: true,
    createdAt: date,
    updatedAt: date,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])),
  };
}

function workspace({
  catalogs,
  importResult,
}: {
  catalogs?: Record<string, Catalog | Promise<Catalog> | ApiError>;
  importResult?: Promise<{ project: ListedProject }>;
} = {}) {
  const projects: ListedProject[] = [];
  const posts: Array<{ path: string; body: ProjectBody }> = [];
  const catalogResults: Record<string, Catalog | Promise<Catalog> | ApiError> = {
    con_a: {
      projects: [
        { id: "a", name: "Folio", rootPath: "/hosts/a/folio" },
        { id: "a2", name: "Folio", rootPath: "/hosts/a/other" },
      ],
    },
    con_b: { projects: [{ id: "b", name: "Folio", rootPath: "/hosts/b/folio" }] },
    ...catalogs,
  };
  const state: { importFailure: ApiError | null; catalogs: typeof catalogResults } = {
    importFailure: null,
    catalogs: catalogResults,
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/meta") return Response.json({ demo: false });
    if (path === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (path === "/api/inbox") return Response.json({ items: [] });
    if (path === "/api/projects" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as ProjectBody;
      posts.push({ path, body });
      if (state.importFailure && body.importPaseo === true) {
        const failure = state.importFailure;
        return Response.json({ error: { code: failure.code, message: failure.message, translations: translations(failure) } }, { status: failure.status });
      }
      if (importResult && body.importPaseo === true && posts.filter((item) => item.body.importPaseo === true).length === 1) {
        const created = await importResult;
        projects.unshift(created.project);
        return Response.json(created, { status: 201 });
      }
      const created = projectDto(body);
      projects.unshift(created);
      return Response.json({ project: created }, { status: 201 });
    }
    if (path === "/api/projects") return Response.json({ projects });
    if (path === "/api/tasks" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as ProjectBody;
      posts.push({ path, body });
      return Response.json({ task: { ...body, id: "tsk_new", projectName: "Folio", workflowState: "idle", status: "backlog", createdAt: date, updatedAt: date } }, { status: 201 });
    }
    if (path.startsWith("/api/tasks")) return Response.json({ tasks: [] });
    if (path === "/api/templates") return Response.json({ templates: [] });
    if (path.split("?")[0] === "/api/connections") {
      return Response.json({
        connections: ["con_a", "con_b", "con_empty"].map((id, index) => ({
          id,
          name: ["甲", "乙", "空"][index],
          transport: "direct",
          place: "ws://127.0.0.1:6767/ws",
          freshness: "none",
          retrying: false,
          retryAttempt: 0,
          lastError: null,
          agents: [],
        })),
      });
    }
    if (path.startsWith("/api/connections/") && path.includes("/catalog")) {
      const id = path.split("/")[3] ?? "";
      const result = state.catalogs[id] ?? { projects: [] };
      if (result instanceof ApiError) {
        return Response.json({ error: { code: result.code, message: result.message, translations: translations(result) } }, { status: result.status });
      }
      return Response.json(await result);
    }
    if (path.includes("/branches")) return Response.json({ branches: [] });
    return Response.json({ [path.split(/[/?]/)[2] ?? "items"]: [] });
  }));
  return {
    projects,
    catalogs: state.catalogs,
    get importFailure() {
      return state.importFailure;
    },
    set importFailure(value: ApiError | null) {
      state.importFailure = value;
    },
    projectPosts: () => posts.filter((item) => item.path === "/api/projects").map((item) => item.body),
    taskPosts: () => posts.filter((item) => item.path === "/api/tasks").map((item) => item.body),
    writes: () => posts.map((item) => item.path),
  };
}

function translations(error: ApiError) {
  const text = error.displayText;
  if (typeof text === "string") return undefined;
  return { "zh-CN": { message: text["zh-CN"] }, en: { message: text.en } };
}

async function mount() {
  await act(async () => root?.unmount());
  history.replaceState(null, "", "/");
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<App />);
  });
}

function dialog() {
  const node = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!node) throw new Error("missing dialog");
  return node;
}

function button(label: string, area: ParentNode | null) {
  return [...area?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((item) => item.textContent?.trim() === label);
}

async function click(label: string, area: ParentNode | null) {
  const target = button(label, area);
  expect(target, label).toBeTruthy();
  await act(async () => target!.click());
}

async function chooseHost(id: string) {
  const select = dialog()?.querySelector<HTMLSelectElement>('select[name="defaultConnectionId"]');
  expect(select).toBeTruthy();
  await act(async () => {
    select!.value = id;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function chooseProject(path: string) {
  const radio = [...dialog()?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []].find((item) => item.closest("label")?.textContent?.includes(path));
  expect(radio, path).toBeTruthy();
  await act(async () => radio!.click());
}

function nameInput() {
  const input = dialog()?.querySelector<HTMLInputElement>('input[name="name"]');
  expect(input).toBeTruthy();
  return input!;
}

function cwdInput() {
  const input = dialog()?.querySelector<HTMLInputElement>('input[name="defaultCwd"]');
  expect(input).toBeTruthy();
  return input!;
}

async function saveTask(title: string) {
  const input = dialog()?.querySelector<HTMLInputElement>('input[name="title"]');
  expect(input).toBeTruthy();
  input!.value = title;
  await click("保存", dialog());
}

async function pressEscape() {
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
}
