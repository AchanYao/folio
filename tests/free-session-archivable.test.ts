import { describe, expect, it } from "vitest";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { projectFreeSessions, type FreeSessionFilters } from "../client/src/features/board/free-sessions.js";
import { sampleAgent } from "./helpers.js";

const filters: FreeSessionFilters = { projectId: "", status: "", priority: "", onlyWaiting: false, onlyFinished: false, query: "" };

function connection(agents: AgentViewDto[]): ConnectionDto {
  return {
    id: "con_a", name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents, modelCatalog: null,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({ id: "free-1", title: "游离会话", cwd: "/repo/app", status: "idle", ...patch }),
    snapshot: "live", execution: "idle", label: "空闲", activeStageBinding: null,
    paseoUrl: "https://paseo.example/h/srv/agent/free-1",
    ...extra,
  };
}

const projects: ProjectDto[] = [{
  id: "prj_default", name: "默认项目", summary: "", defaultTemplateId: null, defaultConnectionId: null,
  defaultCwd: "", defaultModelCandidates: [], defaultPromptTemplate: "", archivedAt: null, maxConcurrency: 0, worktreeEnabled: false, worktreeBase: null, isDefault: true, version: 0,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
}];

describe("free session archivable projection", () => {
  it("allows only idle awaiting-review sessions with no active turn or pending permission, regardless of paseoUrl", () => {
    const agents = [
      agent({ id: "free-idle" }),
      agent({ id: "free-finished", attentionReason: "finished" }, { execution: "finished_turn", paseoUrl: null }),
      agent({ id: "free-unknown-exec" }, { execution: "unknown" }),
      agent({ id: "free-active-turn", activeTurn: { turnId: "t1", startedAt: null } }),
      agent({ id: "free-unknown-status", status: "unknown" }),
      agent({ id: "free-permission", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "允许", description: null }] }),
      agent({ id: "free-running", status: "running", activeTurn: { turnId: "t2", startedAt: null } }, { execution: "running" }),
      agent({ id: "free-initializing", status: "initializing" }, { execution: "initializing" }),
      agent({ id: "free-error", status: "error" }, { execution: "error" }),
      agent({ id: "free-closed", status: "closed" }, { execution: "closed" }),
    ];
    const rows = projectFreeSessions({ connections: [connection(agents)], projects, enabled: true, filters });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get("free-idle")).toMatchObject({ column: "awaiting_review", archivable: true });
    expect(byId.get("free-finished")).toMatchObject({ column: "awaiting_review", archivable: true, paseoUrl: null });
    for (const id of ["free-unknown-exec", "free-active-turn", "free-unknown-status", "free-permission", "free-running", "free-initializing", "free-error"]) {
      expect(byId.get(id)?.archivable, id).toBe(false);
    }
    expect(byId.has("free-closed")).toBe(false);
  });

  it("keeps a session with an active turn out of the archivable set even when the column projection falls back to awaiting review", () => {
    const rows = projectFreeSessions({
      connections: [connection([agent({ id: "free-turn", status: "idle", activeTurn: { turnId: "t", startedAt: null } }, { execution: "idle" })])],
      projects,
      enabled: true,
      filters,
    });
    expect(rows[0]).toMatchObject({ column: "awaiting_review", archivable: false });
  });
});