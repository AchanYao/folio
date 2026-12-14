import { describe, expect, it } from "vitest";
import type { PaseoClient } from "@getpaseo/client";
import {
  OfficialSession,
  completeCatalogProjects,
  dedupeCatalogProjects,
  projectsFromWorkspaceEntries,
} from "../server/paseo/official.js";
import type { PaseoCatalog } from "../server/domain/ports/paseo.js";

describe("paseo catalog projects", () => {
  it("prefers projects.list and keeps the clearest name for a shared root", async () => {
    let workspaceCalls = 0;
    const session = new OfficialSession({
      providers: { listAvailable: async () => ({ providers: [] }) },
      projects: {
        list: async () => ({
          projects: [
            project("p_chat", "/work/viate-bot", "帮我看看这个 bug 怎么修啊顺便把测试和文档都补上然后部署一下"),
            project("p_clear", "/work/viate-bot", "viate-bot"),
            project("p_custom", "/work/antou", "antou", "Folio"),
            project("p_plain", "/work/antou", "antou"),
            project("p_http", "/work/http-server-runner", "http-server-runner"),
            project("p_dc", "/work/datacenter", "datacenter"),
          ],
        }),
      },
      workspaces: {
        list: async () => {
          workspaceCalls += 1;
          return { entries: [] };
        },
      },
    } as unknown as PaseoClient);
    const catalog = await session.listCatalog();
    expect(workspaceCalls).toBe(0);
    expect(catalog.projects).toEqual([
      { id: "p_clear", name: "viate-bot", rootPath: "/work/viate-bot", kind: "git" },
      { id: "p_custom", name: "Folio", rootPath: "/work/antou", kind: "git" },
      { id: "p_http", name: "http-server-runner", rootPath: "/work/http-server-runner", kind: "git" },
      { id: "p_dc", name: "datacenter", rootPath: "/work/datacenter", kind: "git" },
    ]);
    expect(catalog.workspaces).toEqual([
      { id: "p_clear", cwd: "/work/viate-bot", title: "viate-bot" },
      { id: "p_custom", cwd: "/work/antou", title: "Folio" },
      { id: "p_http", cwd: "/work/http-server-runner", title: "http-server-runner" },
      { id: "p_dc", cwd: "/work/datacenter", title: "datacenter" },
    ]);
  });

  it("falls back to deduped project roots when projects.list is missing or empty", async () => {
    const entries = workspaceEntries();
    const thrown = await catalogFrom({
      projects: { list: async () => { throw new Error("unknown method project.list"); } },
      workspaces: { list: async () => ({ entries }) },
    });
    const empty = await catalogFrom({
      projects: { list: async () => ({ projects: [] }) },
      workspaces: { list: async () => ({ entries }) },
    });
    const expected = [
      { id: "prj_bot", name: "viate-bot", rootPath: "/work/viate-bot", kind: "git" },
      { id: "prj_http", name: "http-server-runner", rootPath: "/work/http-server-runner", kind: "git" },
      { id: "prj_dc", name: "datacenter", rootPath: "/work/datacenter", kind: "git" },
    ];
    expect(thrown.projects).toEqual(expected);
    expect(empty.projects).toEqual(expected);
    expect(thrown.workspaces.map((item) => item.cwd)).toEqual(expected.map((item) => item.rootPath));
    expect(thrown.workspaces.some((item) => item.cwd.includes("worktrees") || item.title?.includes("气泡"))).toBe(false);
  });

  it("rebuilds projects from a legacy workspace catalog and drops worktree paths", () => {
    const catalog: PaseoCatalog = {
      providers: [],
      workspaces: [
        { id: "ws_1", cwd: "/work/app", title: "主仓" },
        { id: "ws_chat", cwd: "/work/app", title: "这是一段很长的会话标题用来模拟聊天气泡不应该盖过目录名主仓标题" },
        { id: "ws_tree", cwd: "/work/app/.paseo/worktrees/tmp", title: "临时工作树" },
      ],
    };
    expect(completeCatalogProjects(catalog)).toEqual([{ id: "ws_1", name: "主仓", rootPath: "/work/app" }]);
    expect(projectsFromWorkspaceEntries([])).toEqual([]);
    expect(dedupeCatalogProjects([{ id: "a", name: "", rootPath: "  " }])).toEqual([]);
  });
});

function project(id: string, rootPath: string, displayName: string, customName?: string) {
  return {
    projectId: id,
    projectDisplayName: displayName,
    projectCustomName: customName ?? null,
    projectRootPath: rootPath,
    projectKind: "git" as const,
  };
}

function workspaceEntries() {
  return [
    {
      id: "ws_chat",
      projectId: "prj_bot",
      projectRootPath: "/work/viate-bot",
      workspaceDirectory: "/work/viate-bot/.paseo/worktrees/chat-1",
      workspaceKind: "worktree",
      projectKind: "git",
      title: "今天把登录改掉的气泡",
    },
    {
      id: "ws_root",
      projectId: "prj_bot",
      projectRootPath: "/work/viate-bot",
      workspaceDirectory: "/work/viate-bot",
      workspaceKind: "checkout",
      projectKind: "git",
      title: "另一条气泡",
    },
    {
      id: "ws_http",
      projectId: "prj_http",
      projectRootPath: "/work/http-server-runner",
      workspaceDirectory: "/work/http-server-runner",
      workspaceKind: "checkout",
      projectKind: "git",
      title: "随便聊聊 http",
    },
    {
      id: "ws_orphan",
      projectId: null,
      projectRootPath: "",
      workspaceDirectory: "/tmp/folio/.paseo/worktrees/orphan",
      workspaceKind: "worktree",
      title: "临时 worktree",
    },
    {
      id: "ws_dc",
      projectId: "prj_dc",
      projectRootPath: "/work/datacenter",
      workspaceDirectory: "/work/datacenter/worktrees/feature",
      workspaceKind: "worktree",
      projectKind: "git",
      title: "feature chat",
    },
  ];
}

async function catalogFrom(client: { projects: { list: () => Promise<unknown> }; workspaces: { list: () => Promise<unknown> } }): Promise<PaseoCatalog> {
  const session = new OfficialSession({
    providers: { listAvailable: async () => ({ providers: [] }) },
    ...client,
  } as unknown as PaseoClient);
  return session.listCatalog();
}
