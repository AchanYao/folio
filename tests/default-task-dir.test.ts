import { describe, expect, it } from "vitest";
import { ensureDefaultTaskDirectory, liveSessionDefaultTaskDirectory } from "../server/paseo/default-task-dir.js";
import { projectsFromWorkspaceEntries } from "../server/paseo/official.js";

type Call = { method: string; args: unknown[] };

function daemon(script: {
  create?: Array<unknown>;
  add?: unknown;
  removeError?: unknown;
  renameError?: unknown;
  unsupported?: Array<"create" | "add" | "remove" | "rename">;
}) {
  const calls: Call[] = [];
  const createQueue = [...(script.create ?? [])];
  const unsupported = new Set(script.unsupported ?? []);
  const client: Record<string, unknown> = {
    createProjectDirectory: async (...args: unknown[]) => {
      calls.push({ method: "create", args });
      const next = createQueue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    addProject: async (...args: unknown[]) => {
      calls.push({ method: "add", args });
      return script.add;
    },
    removeProject: async (...args: unknown[]) => {
      calls.push({ method: "remove", args });
      if (script.removeError) throw script.removeError;
      return { removedWorkspaceIds: [] };
    },
    renameProject: async (...args: unknown[]) => {
      calls.push({ method: "rename", args });
      if (script.renameError) throw script.renameError;
      return { customName: "folio-task" };
    },
  };
  for (const key of unsupported) delete client[`${key}Project`];
  if (unsupported.has("remove")) delete client.removeProject;
  if (unsupported.has("rename")) delete client.renameProject;
  return { client, calls };
}

describe("ensureDefaultTaskDirectory", () => {
  it("creates ~/.folio/tasks once and best-effort renames the project to folio-task", async () => {
    const { client, calls } = daemon({
      create: [{ directoryPath: "/Users/u/.folio/tasks", project: { projectId: "prj_tasks", projectRootPath: "/Users/u/.folio/tasks", projectCustomName: null }, error: null, errorCode: null }],
    });
    await expect(ensureDefaultTaskDirectory(client)).resolves.toBe("/Users/u/.folio/tasks");
    expect(calls).toEqual([
      { method: "create", args: [{ parentPath: "~/.folio", name: "tasks" }] },
      { method: "rename", args: ["prj_tasks", "folio-task"] },
    ]);
  });

  it("creates ~/.folio first when missing, removes its project registration, and retries tasks", async () => {
    const { client, calls } = daemon({
      create: [
        { directoryPath: null, project: null, error: "parent missing", errorCode: "parent_directory_not_found" },
        { directoryPath: "/Users/u/.folio", project: { projectId: "prj_folio", projectRootPath: "/Users/u/.folio", projectCustomName: null }, error: null, errorCode: null },
        { directoryPath: "/Users/u/.folio/tasks", project: { projectId: "prj_tasks", projectRootPath: "/Users/u/.folio/tasks", projectCustomName: null }, error: null, errorCode: null },
      ],
    });
    await expect(ensureDefaultTaskDirectory(client)).resolves.toBe("/Users/u/.folio/tasks");
    expect(calls).toEqual([
      { method: "create", args: [{ parentPath: "~/.folio", name: "tasks" }] },
      { method: "create", args: [{ parentPath: "~", name: ".folio" }] },
      { method: "remove", args: ["prj_folio"] },
      { method: "create", args: [{ parentPath: "/Users/u/.folio", name: "tasks" }] },
      { method: "rename", args: ["prj_tasks", "folio-task"] },
    ]);
  });

  it("reuses an existing tasks directory via addProject and fails safely when it is not a directory", async () => {
    const existing = daemon({
      create: [{ directoryPath: "~/.folio/tasks", project: null, error: "exists", errorCode: "directory_exists" }],
      add: { project: { projectId: "prj_tasks", projectRootPath: "/real/home/.folio/tasks", projectKind: "directory", projectCustomName: null }, error: null, errorCode: null },
    });
    await expect(ensureDefaultTaskDirectory(existing.client)).resolves.toBe("/real/home/.folio/tasks");
    expect(existing.calls).toEqual([
      { method: "create", args: [{ parentPath: "~/.folio", name: "tasks" }] },
      { method: "add", args: ["~/.folio/tasks"] },
      { method: "rename", args: ["prj_tasks", "folio-task"] },
    ]);

    const existingCustom = daemon({
      create: [{ directoryPath: "~/.folio/tasks", project: null, error: "exists", errorCode: "directory_exists" }],
      add: { project: { projectId: "prj_tasks", projectRootPath: "/real/tasks", projectKind: "directory", projectCustomName: "My Tasks" }, error: null, errorCode: null },
    });
    await expect(ensureDefaultTaskDirectory(existingCustom.client)).resolves.toBe("/real/tasks");
    expect(existingCustom.calls.some((call) => call.method === "rename")).toBe(false);

    const existingGit = daemon({
      create: [{ directoryPath: "~/.folio/tasks", project: null, error: "exists", errorCode: "directory_exists" }],
      add: { project: { projectId: "prj_tasks_git", projectRootPath: "/real/home/.folio/tasks", projectKind: "git", projectCustomName: null }, error: null, errorCode: null },
    });
    await expect(ensureDefaultTaskDirectory(existingGit.client)).resolves.toBeNull();
    expect(existingGit.calls.some((call) => call.method === "rename")).toBe(false);

    const existingMissingKind = daemon({
      create: [{ directoryPath: "~/.folio/tasks", project: null, error: "exists", errorCode: "directory_exists" }],
      add: { project: { projectId: "prj_tasks_unknown", projectRootPath: "/real/home/.folio/tasks", projectCustomName: null }, error: null, errorCode: null },
    });
    await expect(ensureDefaultTaskDirectory(existingMissingKind.client)).resolves.toBeNull();
    expect(existingMissingKind.calls.some((call) => call.method === "rename")).toBe(false);

    const createdGit = daemon({
      create: [{ directoryPath: "/Users/u/.folio/tasks", project: { projectId: "prj_git", projectRootPath: "/Users/u/.folio/tasks", projectKind: "git", projectCustomName: null }, error: null, errorCode: null }],
    });
    await expect(ensureDefaultTaskDirectory(createdGit.client)).resolves.toBeNull();
    expect(createdGit.calls.some((call) => call.method === "rename")).toBe(false);

    const notDirectory = daemon({
      create: [{ directoryPath: "~/.folio/tasks", project: null, error: "exists", errorCode: "directory_exists" }],
      add: { project: null, error: "not found", errorCode: "directory_not_found" },
    });
    await expect(ensureDefaultTaskDirectory(notDirectory.client)).resolves.toBeNull();
    expect(notDirectory.calls.some((call) => call.method === "rename")).toBe(false);
  });

  it("returns null for old daemons, permission errors, filesystem throws, and rename failures", async () => {
    const old = daemon({ unsupported: ["create", "add", "remove", "rename"] });
    await expect(ensureDefaultTaskDirectory(old.client)).resolves.toBeNull();
    expect(old.calls).toEqual([]);

    const denied = daemon({ create: [{ directoryPath: null, project: null, error: "denied", errorCode: "permission_denied" }] });
    await expect(ensureDefaultTaskDirectory(denied.client)).resolves.toBeNull();
    expect(denied.calls.some((call) => call.method === "rename")).toBe(false);

    const throwing = daemon({ create: [new Error("boom")] });
    await expect(ensureDefaultTaskDirectory(throwing.client)).resolves.toBeNull();

    const renameFails = daemon({
      create: [{ directoryPath: "/Users/u/.folio/tasks", project: { projectId: "prj_tasks", projectRootPath: "/Users/u/.folio/tasks", projectCustomName: null }, error: null, errorCode: null }],
      renameError: new Error("rename denied"),
    });
    await expect(ensureDefaultTaskDirectory(renameFails.client)).resolves.toBe("/Users/u/.folio/tasks");
  });

  it("delegates only from a connected live session", async () => {
    let calls = 0;
    const session = { ensureDefaultTaskDirectory: async () => { calls += 1; return "/home/u/.folio/tasks"; } };
    await expect(liveSessionDefaultTaskDirectory({ connection: "connected", session })).resolves.toBe("/home/u/.folio/tasks");
    await expect(liveSessionDefaultTaskDirectory({ connection: "disconnected", session })).resolves.toBeNull();
    await expect(liveSessionDefaultTaskDirectory({ connection: "connected", session: {} })).resolves.toBeNull();
    await expect(liveSessionDefaultTaskDirectory({ connection: "connected", session: { ensureDefaultTaskDirectory: async () => { throw new Error("rpc"); } } })).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it("maps legacy workspaceKind to project kind when projectKind is absent", () => {
    const projects = projectsFromWorkspaceEntries([
      { id: "ws_dir", projectId: "prj_dir", projectRootPath: "/work/dir", workspaceDirectory: "/work/dir", workspaceKind: "directory", title: "dir" },
      { id: "ws_checkout", projectId: "prj_co", projectRootPath: "/work/co", workspaceDirectory: "/work/co", workspaceKind: "checkout", title: "co" },
      { id: "ws_local", projectId: "prj_local", projectRootPath: "/work/local", workspaceDirectory: "/work/local", workspaceKind: "local_checkout", title: "local" },
      { id: "ws_unknown", projectId: "prj_unknown", projectRootPath: "/work/unknown", workspaceDirectory: "/work/unknown", title: "unknown" },
    ] as never);
    expect(projects).toEqual([
      { id: "prj_dir", name: "dir", rootPath: "/work/dir", kind: "directory" },
      { id: "prj_co", name: "co", rootPath: "/work/co", kind: "git" },
      { id: "prj_local", name: "local", rootPath: "/work/local", kind: "git" },
      { id: "prj_unknown", name: "unknown", rootPath: "/work/unknown" },
    ]);
  });
});