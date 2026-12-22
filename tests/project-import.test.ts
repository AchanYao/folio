import { afterEach, describe, expect, it } from "vitest";
import { dedupeCatalogProjects } from "../server/paseo/official.js";
import { authed, boot, cleanup, login } from "./helpers.js";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("paseo project import", () => {
  it("treats separator and trailing-slash variants of one root as the same catalog project, including the filesystem root", () => {
    const merged = dedupeCatalogProjects(["/", "\\", "//", "\\\\"].map((rootPath, index) => ({
      id: `root-${index}`,
      name: "root",
      rootPath,
    })));
    expect(merged).toHaveLength(1);

    const apps = dedupeCatalogProjects([
      { id: "slash", name: "App", rootPath: "/work/app/" },
      { id: "backslash", name: "App", rootPath: "\\work\\app" },
    ]);
    expect(apps).toHaveLength(1);
    expect(dedupeCatalogProjects([
      { id: "lower", name: "App", rootPath: "/work/app" },
      { id: "upper", name: "App", rootPath: "/Work/App" },
    ])).toHaveLength(2);
  });

  it("creates one Folio project from the catalog identity and leaves every other setting at the normal default", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const host = await createHost(desk, auth, "甲");
    const response = await postProject(desk, auth, {
      importPaseo: true,
      name: "  Folio  ",
      summary: "不应写入",
      defaultTemplateId: "tpl_missing",
      defaultConnectionId: host,
      defaultCwd: "  /work/folio  ",
      maxConcurrency: 4,
      worktreeEnabled: false,
      worktreeBase: "/tmp/not-a-base",
    });
    expect(response.status).toBe(201);
    const created = await readProject(response);
    expect(created.project).toMatchObject({
      name: "Folio",
      summary: "",
      defaultTemplateId: null,
      defaultConnectionId: host,
      defaultCwd: "/work/folio",
      maxConcurrency: 0,
      worktreeBase: null,
      worktreeEnabled: true,
    });
    expect(desk.session.catalogCalls).toBe(0);
    expect(desk.session.creates).toEqual([]);

    const task = await postJson(desk, auth, "/api/tasks", { projectId: created.project.id, title: "记一笔" });
    expect(task.status).toBe(201);
    const taskBody = await readTask(task);
    expect(taskBody.task).toMatchObject({ projectId: created.project.id, title: "记一笔", status: "backlog", workflowState: "idle" });
    expect(desk.store.tasks.listTasks({ projectId: created.project.id })).toHaveLength(1);

    const listed = await readProjectList(await get(desk, auth, "/api/projects"));
    expect(listed.projects.map((item) => item.id)).toEqual([created.project.id, DEFAULT_PROJECT_ID]);
  });

  it("rejects a second import of the same host and root, including renames, slash forms, and a lost-response retry", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const [firstHost, secondHost] = [await createHost(desk, auth, "甲"), await createHost(desk, auth, "乙")];
    const imported = await readProject(await postProject(desk, auth, importBody(firstHost, "目录名", "/work/app/")));
    expect(imported.project.defaultCwd).toBe("/work/app/");

    const renamed = await desk.app.request(`http://localhost/api/projects/${imported.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ name: "改名后的", version: imported.project.version }),
    }));
    expect(renamed.status).toBe(200);

    const again = await postProject(desk, auth, importBody(firstHost, "目录名", "/work/app"));
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toMatchObject({
      code: "project_root_taken",
      message: "这台宿主机上已有使用该根目录的项目，没有新增或覆盖。",
    });
    const slashed = await postProject(desk, auth, importBody(firstHost, "别的名字", "\\work\\app\\"));
    expect(slashed.status).toBe(409);

    const english = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify(importBody(firstHost, "目录名", "/work/app")),
    }));
    expect(english.status).toBe(409);
    expect((await errorOf(english)).message).toBe("This host already has a project with that root directory. Nothing was added or overwritten.");

    const listed = await readProjectList(await get(desk, auth, "/api/projects"));
    expect(listed.projects).toHaveLength(2);
    expect(listed.projects[0]).toMatchObject({ name: "改名后的", defaultCwd: "/work/app/", defaultConnectionId: firstHost });

    const sameName = await postProject(desk, auth, importBody(firstHost, "改名后的", "/work/other"));
    expect(sameName.status).toBe(201);
    const otherHost = await postProject(desk, auth, importBody(secondHost, "乙上的", "/work/app/"));
    expect(otherHost.status).toBe(201);
    const differentCase = await postProject(desk, auth, importBody(firstHost, "大写", "/Work/App"));
    expect(differentCase.status).toBe(201);

    const manual = await postProject(desk, auth, {
      name: "手工同目录",
      defaultConnectionId: firstHost,
      defaultCwd: "/work/app",
    });
    expect(manual.status).toBe(201);
    const unbound = await postProject(desk, auth, { name: "未绑定宿主机", defaultCwd: "/work/app" });
    expect(unbound.status).toBe(201);
    const importedDespiteUnbound = await postProject(desk, auth, importBody(secondHost, "乙的根", "/"));
    expect(importedDespiteUnbound.status).toBe(201);
    const rootAgain = await postProject(desk, auth, importBody(secondHost, "重复根", "\\"));
    expect(rootAgain.status).toBe(409);

    expect(await readProjectList(await get(desk, auth, "/api/projects"))).toMatchObject({
      projects: expect.any(Array),
    });
    expect(desk.store.tasks.listProjects()).toHaveLength(8);
  });

  it("lets only one of two simultaneous imports create the project", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const host = await createHost(desk, auth, "甲");
    const [left, right] = await Promise.all([
      postProject(desk, auth, importBody(host, "同时", "/work/once")),
      postProject(desk, auth, importBody(host, "同时", "/work/once/")),
    ]);
    expect([left.status, right.status].sort()).toEqual([201, 409]);
    expect(desk.store.tasks.listProjects()).toHaveLength(2);
    expect(desk.store.tasks.listTasks({})).toHaveLength(0);
  });

  it("refuses an import that is missing a host, too long, or not a boolean, and does not create a project", async () => {
    const desk = await start();
    const auth = await login(desk.app, desk.passphrase);
    const host = await createHost(desk, auth, "甲");
    const cases = [
      [{ importPaseo: true, name: "Folio", defaultCwd: "/work/app" }, "import_connection_required"],
      [{ importPaseo: true, name: "Folio", defaultConnectionId: "con_missing", defaultCwd: "/work/app" }, "bad_connection"],
      [{ importPaseo: true, name: "Folio", defaultConnectionId: host, defaultCwd: "" }, "bad_field"],
      [{ importPaseo: true, name: "", defaultConnectionId: host, defaultCwd: "/work/app" }, "bad_field"],
      [{ importPaseo: true, name: "名".repeat(81), defaultConnectionId: host, defaultCwd: "/work/app" }, "bad_field"],
      [{ importPaseo: true, name: "Folio", defaultConnectionId: host, defaultCwd: "/".repeat(2001) }, "bad_field"],
      [{ importPaseo: "yes", name: "Folio", defaultConnectionId: host, defaultCwd: "/work/app" }, "bad_field"],
    ] as const;
    for (const [body, code] of cases) {
      const response = await postProject(desk, auth, body);
      expect(response.status, code).toBe(400);
      expect((await errorOf(response)).code).toBe(code);
    }
    const exact = await postProject(desk, auth, importBody(host, "名".repeat(80), `/${"p".repeat(1999)}`));
    expect(exact.status).toBe(201);
    expect(desk.store.tasks.listProjects()).toHaveLength(2);
  });
});

async function start() {
  const desk = await boot();
  opened.push(desk);
  return desk;
}

function importBody(connectionId: string, name: string, defaultCwd: string) {
  return { importPaseo: true, name, defaultConnectionId: connectionId, defaultCwd };
}

async function createHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await postJson(desk, auth, "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(response.status).toBe(201);
  const body = await response.json() as { connection?: { id?: string } };
  if (!body.connection?.id) throw new Error("missing connection");
  return body.connection.id;
}

function postProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, body: Record<string, unknown>) {
  return postJson(desk, auth, "/api/projects", body);
}

function postJson(desk: OpenedFolio, auth: { cookie: string; csrf: string }, path: string, body: Record<string, unknown>) {
  return desk.app.request(`http://localhost${path}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
}

function get(desk: OpenedFolio, auth: { cookie: string; csrf: string }, path: string) {
  return desk.app.request(`http://localhost${path}`, authed(auth));
}

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  const body = await response.json() as { error?: { code?: string; message?: string } };
  if (!body.error?.code || !body.error.message) throw new Error("missing error");
  return { code: body.error.code, message: body.error.message };
}

async function readProject(response: Response): Promise<{ project: { id: string; name: string; summary: string; defaultTemplateId: string | null; defaultConnectionId: string | null; defaultCwd: string; maxConcurrency: number; schedulingPolicy: string; worktreeBase: string | null; worktreeEnabled: boolean; version: number } }> {
  const body = await response.json() as { project?: { id: string } };
  if (!body.project?.id) throw new Error("missing project");
  return body as { project: { id: string; name: string; summary: string; defaultTemplateId: string | null; defaultConnectionId: string | null; defaultCwd: string; maxConcurrency: number; schedulingPolicy: string; worktreeBase: string | null; worktreeEnabled: boolean; version: number } };
}

async function readProjectList(response: Response): Promise<{ projects: Array<{ id: string; name: string; defaultCwd: string; defaultConnectionId: string | null }> }> {
  expect(response.status).toBe(200);
  const body = await response.json() as { projects?: unknown };
  if (!Array.isArray(body.projects)) throw new Error("missing projects");
  return body as { projects: Array<{ id: string; name: string; defaultCwd: string; defaultConnectionId: string | null }> };
}

async function readTask(response: Response): Promise<{ task: { projectId: string; title: string; status: string; workflowState: string } }> {
  const body = await response.json() as { task?: { projectId?: string } };
  if (!body.task?.projectId) throw new Error("missing task");
  return body as { task: { projectId: string; title: string; status: string; workflowState: string } };
}
