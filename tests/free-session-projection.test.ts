import { describe, expect, it } from "vitest";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { projectForDirectory, projectFreeSessions, type FreeSessionFilters } from "../client/src/features/board/free-sessions.js";
import { sampleAgent } from "./helpers.js";

function project(partial: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    summary: "", defaultTemplateId: null, defaultConnectionId: "con_a", defaultCwd: "",
    defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, maxConcurrency: 0,
    worktreeEnabled: false, worktreeBase: null, isDefault: false, version: 0,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
    ...partial,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({
      id: "agt_1", title: "排查构建", provider: "claude", model: "claude-sonnet", cwd: "/repo/app",
      status: "idle", updatedAt: "2026-12-07T10:00:00.000Z", ...patch,
    }),
    snapshot: "live", execution: "idle", label: "空闲", activeStageBinding: null, paseoUrl: "https://paseo.example/h/srv/agent/agt_1",
    ...extra,
  };
}

function connection(partial: Partial<ConnectionDto> & { id?: string } = {}): ConnectionDto {
  return {
    id: "con_a", name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
    ...partial,
  };
}

const defaults: FreeSessionFilters = { projectId: "", status: "", priority: "", onlyWaiting: false, onlyFinished: false, query: "" };

const projects = [
  project({ id: "prj_default", name: "默认项目", isDefault: true, defaultConnectionId: null, defaultCwd: "" }),
  project({ id: "prj_repo", name: "仓库", defaultConnectionId: "con_a", defaultCwd: "/repo" }),
  project({ id: "prj_pkg", name: "子包", defaultConnectionId: "con_a", defaultCwd: "/repo/packages" }),
  project({ id: "prj_other_host", name: "别处", defaultConnectionId: "con_b", defaultCwd: "/repo" }),
  project({ id: "prj_win", name: "Windows", defaultConnectionId: "con_w", defaultCwd: "C:\\Work\\App\\" }),
];

describe("free session board projection", () => {
  it("returns nothing while disabled and only projects live unmanaged active sessions", () => {
    const live = connection({ agents: [
      agent({ id: "free-ok", title: "正常游离" }),
      agent({ id: "free-archived", archivedAt: "2026-12-01T00:00:00.000Z" }),
      agent({ id: "free-bound" }, { activeStageBinding: { taskId: "tsk_1", taskTitle: "任务", stageId: "stg_1", stageName: "开发", runId: "run_1" } }),
      agent({ id: "free-owned", labels: { "folio.task_id": "tsk_2" } }),
      agent({ id: "free-blank-label", labels: { "folio.task_id": "   " } }),
      agent({ id: "free-closed-status", status: "closed" }),
      agent({ id: "free-closed-exec" }, { execution: "closed" }),
    ] });
    const stale = connection({ id: "con_stale", freshness: "stale", agents: [agent({ id: "free-stale" })] });
    const none = connection({ id: "con_none", freshness: "none", agents: [agent({ id: "free-none" })] });
    expect(projectFreeSessions({ connections: [live], projects, enabled: false, filters: defaults })).toEqual([]);
    const rows = projectFreeSessions({ connections: [live, stale, none], projects, enabled: true, filters: defaults });
    expect(rows.map((row) => row.id)).toEqual(["free-blank-label", "free-ok"]);
    expect(rows.find((row) => row.id === "free-ok")).toMatchObject({
      title: "正常游离", connectionId: "con_a", hostName: "开发宿主机", projectId: "prj_repo", projectName: "仓库",
      column: "awaiting_review", chipKind: "idle", paseoUrl: "https://paseo.example/h/srv/agent/agt_1",
      provider: "claude", model: "claude-sonnet", cwd: "/repo/app",
    });
    const unlinked = projectFreeSessions({ connections: [connection({ agents: [agent({ id: "free-url-null" }, { paseoUrl: null })] })], projects, enabled: true, filters: defaults });
    expect(unlinked[0]?.paseoUrl).toBeNull();
  });

  it("maps permission, error, running, initializing, and stopped sessions to the fixed board columns", () => {
    const cases: Array<[Partial<NormalizedAgent>, Partial<AgentViewDto>, string, string]> = [
      [{ status: "idle", pendingPermissions: [{ id: "p", name: "bash", kind: "tool", title: "允许", description: null }] }, {}, "blocked", "permission"],
      [{ status: "idle" }, { execution: "permission" }, "blocked", "permission"],
      [{ status: "running", pendingPermissions: [{ id: "p", name: "bash", kind: "tool", title: "允许", description: null }] }, { execution: "running" }, "blocked", "permission"],
      [{ status: "error", lastError: "boom" }, { execution: "error" }, "blocked", "error"],
      [{ status: "error" }, { execution: "idle" }, "blocked", "error"],
      [{ status: "idle" }, { execution: "error" }, "blocked", "error"],
      [{ status: "running", activeTurn: { turnId: "t", startedAt: null } }, { execution: "running" }, "in_progress", "running"],
      [{ status: "running" }, { execution: "idle" }, "in_progress", "running"],
      [{ status: "idle" }, { execution: "running" }, "in_progress", "running"],
      [{ status: "initializing" }, { execution: "initializing" }, "in_progress", "initializing"],
      [{ status: "initializing" }, { execution: "idle" }, "in_progress", "initializing"],
      [{ status: "idle" }, { execution: "initializing" }, "in_progress", "initializing"],
      [{ status: "idle" }, { execution: "finished_turn" }, "awaiting_review", "finished_turn"],
      [{ status: "idle" }, { execution: "idle" }, "awaiting_review", "idle"],
      [{ status: "idle" }, { execution: "unknown" }, "awaiting_review", "idle"],
    ];
    const connections = [connection({
      agents: cases.map(([normalized, extra], index) => agent({ id: `free-${index}`, updatedAt: `2026-12-07T10:${String(30 - index).padStart(2, "0")}:00.000Z`, ...normalized }, extra)),
    })];
    const rows = projectFreeSessions({ connections, projects, enabled: true, filters: defaults });
    const byId = new Map(rows.map((row) => [row.id, row]));
    cases.forEach((_, index) => {
      const row = byId.get(`free-${index}`);
      expect(row?.column, `case ${index}`).toBe(cases[index]![2]);
      expect(row?.chipKind, `case ${index}`).toBe(cases[index]![3]);
    });
    expect(new Set(rows.map((row) => row.column)).size).toBe(3);
    expect(rows.some((row) => row.column === ("backlog" as string) || row.column === ("done" as string) || row.column === ("closed" as string))).toBe(false);
  });

  it("derives projects by same-host longest directory boundary match and falls back to the default project or host name", () => {
    expect(projectForDirectory(projects, "con_a", "/repo/packages/web")?.id).toBe("prj_pkg");
    expect(projectForDirectory(projects, "con_a", "/repo/packages")?.id).toBe("prj_pkg");
    expect(projectForDirectory(projects, "con_a", "/repo/")?.id).toBe("prj_repo");
    expect(projectForDirectory(projects, "con_a", "/repo2/app")).toBeNull();
    expect(projectForDirectory(projects, "con_a", "/other")).toBeNull();
    expect(projectForDirectory(projects, "con_b", "/repo/packages/web")?.id).toBe("prj_other_host");
    expect(projectForDirectory(projects, "con_w", "c:/work/app/src")?.id).toBe("prj_win");
    expect(projectForDirectory(projects, "con_w", "C:/WORK/APP")?.id).toBe("prj_win");
    expect(projectForDirectory(projects, "con_w", "C:\\WORK\\APP\\SRC\\")?.id).toBe("prj_win");

    const rows = projectFreeSessions({
      connections: [
        connection({ agents: [
          agent({ id: "free-pkg", cwd: "/repo/packages/web" }),
          agent({ id: "free-unmatched", cwd: "/elsewhere" }),
          agent({ id: "free-repo2", cwd: "/repo2" }),
        ] }),
        connection({ id: "con_w", name: "Windows 宿主机", agents: [agent({ id: "free-win", cwd: "c:/work/app/src" })] }),
        connection({ id: "con_plain", name: "无默认项目宿主机", agents: [agent({ id: "free-plain", cwd: "/repo/app" })] }),
      ],
      projects,
      enabled: true,
      filters: defaults,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("free-pkg")).toMatchObject({ projectId: "prj_pkg", projectName: "子包" });
    expect(byId.get("free-unmatched")).toMatchObject({ projectId: "prj_default", projectName: "默认项目" });
    expect(byId.get("free-repo2")).toMatchObject({ projectId: "prj_default", projectName: "默认项目" });
    expect(byId.get("free-win")).toMatchObject({ projectId: "prj_win", projectName: "Windows" });
    // The same /repo path on another host never borrows con_a's project.
    expect(byId.get("free-plain")).toMatchObject({ projectId: "prj_default", projectName: "默认项目" });

    const noDefault = projectFreeSessions({
      connections: [connection({ id: "con_x", name: "独立宿主机", agents: [agent({ id: "free-x", cwd: "/nowhere" })] })],
      projects: projects.filter((item) => !item.isDefault),
      enabled: true,
      filters: defaults,
    });
    expect(noDefault[0]).toMatchObject({ projectId: null, projectName: "独立宿主机" });
  });

  it("follows project, status, query, and exclusion filters and sorts by updatedAt descending", () => {
    const connections = [connection({ agents: [
      agent({ id: "agt-alpha", title: "Alpha 构建", model: "gpt-5", provider: "codex", cwd: "/repo/packages/web", updatedAt: "2026-12-07T09:00:00.000Z", status: "running" }, { execution: "running" }),
      agent({ id: "agt-beta", title: "Beta 排障", model: "claude-opus", provider: "claude", cwd: "/other", updatedAt: "2026-12-07T11:00:00.000Z", status: "error" }, { execution: "error" }),
      agent({ id: "agt-gamma", title: null, model: null, provider: "gemini", cwd: "/repo", updatedAt: "invalid-date" }, { execution: "idle" }),
      agent({ id: "agt-delta", title: "Delta 等待权限", cwd: "/repo/packages", updatedAt: "2026-12-07T10:00:00.000Z", pendingPermissions: [{ id: "p", name: "bash", kind: "tool", title: "允许", description: null }] }),
    ] })];
    const all = projectFreeSessions({ connections, projects, enabled: true, filters: defaults });
    expect(all.map((row) => row.id)).toEqual(["agt-beta", "agt-delta", "agt-alpha", "agt-gamma"]);
    expect(all.find((row) => row.id === "agt-gamma")).toMatchObject({ title: "agt-gamm" });

    const ids = (filters: Partial<FreeSessionFilters>) =>
      projectFreeSessions({ connections, projects, enabled: true, filters: { ...defaults, ...filters } }).map((row) => row.id);

    for (const hidden of [{ onlyWaiting: true }, { onlyFinished: true }, { priority: "high" }, { priority: " urgent " }]) {
      expect(ids(hidden), JSON.stringify(hidden)).toEqual([]);
    }
    expect(ids({ projectId: "prj_pkg" })).toEqual(["agt-delta", "agt-alpha"]);
    expect(ids({ projectId: "prj_default" })).toEqual(["agt-beta"]);
    expect(ids({ projectId: "prj_repo" })).toEqual(["agt-gamma"]);
    expect(ids({ projectId: "prj_missing" })).toEqual([]);
    expect(ids({ status: "in_progress" })).toEqual(["agt-alpha"]);
    expect(ids({ status: "blocked" })).toEqual(["agt-beta", "agt-delta"]);
    expect(ids({ status: "awaiting_review" })).toEqual(["agt-gamma"]);
    expect(ids({ status: "backlog" })).toEqual([]);
    expect(ids({ status: "done" })).toEqual([]);

    for (const query of ["alpha", "ALPHA 构建", "agt-beta", "开发宿主机", "GPT-5", "codex", "/repo/packages", "子包", "默认项目", "claude"]) {
      expect(ids({ query }), query).not.toEqual([]);
    }
    expect(ids({ query: "nothing-here" })).toEqual([]);
    expect(ids({ query: "  " })).toHaveLength(4);
  });
});