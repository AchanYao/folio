import { describe, expect, it } from "vitest";
import type { AgentViewDto } from "@shared/dto/connection.js";
import {
  buildFleetForest,
  classifyFleetHealth,
  flattenFleetForest,
} from "@shared/fleet-tree.js";

function makeAgent(overrides: Partial<AgentViewDto> & { id: string }): AgentViewDto {
  return {
    title: overrides.id,
    provider: "codex",
    model: "gpt-5",
    cwd: "/work/folio",
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: null,
    updatedAt: "2026-12-22T00:00:00.000Z",
    background: false,
    workspaceId: null,
    snapshot: "live",
    execution: "idle",
    label: "空闲",
    ...overrides,
  };
}

describe("buildFleetForest", () => {
  it("groups parent -> child -> grandchild hierarchies and computes subtree rollups", () => {
    const coord = makeAgent({
      id: "agt_coord",
      title: "Coordinator",
      status: "running",
      execution: "running",
      updatedAt: "2026-12-22T00:05:00.000Z",
    });
    const workerA = makeAgent({
      id: "agt_worker_a",
      title: "Worker A",
      status: "running",
      execution: "running",
      labels: { "paseo.parent-agent-id": "agt_coord" },
      updatedAt: "2026-12-22T00:04:00.000Z",
    });
    const workerB = makeAgent({
      id: "agt_worker_b",
      title: "Worker B",
      status: "idle",
      execution: "permission",
      pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Run npm", description: null }],
      pendingPermissionCount: 1,
      parentAgentId: "agt_coord",
      activeStageBinding: {
        taskId: "tsk_1",
        taskTitle: "Formal task",
        stageId: "stg_1",
        stageName: "Implement",
        runId: "run_1",
      },
      updatedAt: "2026-12-22T00:03:00.000Z",
    });
    const grandChild = makeAgent({
      id: "agt_grand",
      title: "Grandchild Researcher",
      status: "idle",
      execution: "finished_turn",
      labels: { "paseo.parent-agent-id": "agt_worker_a" },
      updatedAt: "2026-12-22T00:02:00.000Z",
    });

    const forest = buildFleetForest([grandChild, workerB, coord, workerA]);
    expect(forest.hasHierarchy).toBe(true);
    expect(forest.roots).toHaveLength(1);
    const root = forest.roots[0]!;
    expect(root.agent.id).toBe("agt_coord");
    expect(root.depth).toBe(0);
    // Attention sorts before running among siblings
    expect(root.children.map((node) => node.agent.id)).toEqual(["agt_worker_b", "agt_worker_a"]);
    expect(root.children[1]!.children.map((node) => node.agent.id)).toEqual(["agt_grand"]);
    expect(root.children[1]!.children[0]!.depth).toBe(2);

    expect(root.counts).toEqual({
      totalNodes: 4,
      runningCount: 2,
      attentionCount: 2,
      idleCount: 0,
      unconfirmedCount: 0,
      closedCount: 0,
      linkedTaskCount: 1,
      unlinkedCount: 3,
    });
    expect(forest.counts).toEqual(root.counts);
  });

  it("handles self-parenting and multi-node cycles deterministically without dropping nodes", () => {
    const selfRef = makeAgent({ id: "agt_self", parentAgentId: "agt_self" });
    const a = makeAgent({ id: "agt_a", labels: { "paseo.parent-agent-id": "agt_c" } });
    const b = makeAgent({ id: "agt_b", labels: { "paseo.parent-agent-id": "agt_a" } });
    const c = makeAgent({ id: "agt_c", labels: { "paseo.parent-agent-id": "agt_b" } });

    const forest = buildFleetForest([c, b, selfRef, a]);
    const allIds = flattenFleetForest(forest.roots).map((node) => node.agent.id).sort();
    expect(allIds).toEqual(["agt_a", "agt_b", "agt_c", "agt_self"]);

    // Cycle a -> c -> b -> a breaks deterministically at agt_a (smallest id in cycle)
    const rootIds = forest.roots.map((node) => node.agent.id).sort();
    expect(rootIds).toEqual(["agt_a", "agt_self"]);
    const cycleRoot = forest.roots.find((node) => node.agent.id === "agt_a")!;
    expect(cycleRoot.children.map((node) => node.agent.id)).toEqual(["agt_b"]);
    expect(cycleRoot.children[0]!.children.map((node) => node.agent.id)).toEqual(["agt_c"]);
  });

  it("places orphans with missing or archived parents as roots with missingParentId", () => {
    const archivedParent = makeAgent({
      id: "agt_old_parent",
      archivedAt: "2026-12-21T23:00:00.000Z",
      status: "closed",
      execution: "closed",
    });
    const orphan = makeAgent({
      id: "agt_orphan",
      status: "running",
      execution: "running",
      labels: { "paseo.parent-agent-id": "agt_old_parent" },
    });
    const missing = makeAgent({
      id: "agt_missing_parent",
      labels: { "paseo.parent-agent-id": "agt_never_seen" },
    });

    const activeForest = buildFleetForest([archivedParent, orphan, missing], { scope: "active" });
    expect(activeForest.roots.map((node) => node.agent.id)).toEqual(["agt_orphan", "agt_missing_parent"]);
    expect(activeForest.roots[0]!.missingParentId).toBe("agt_old_parent");
    expect(activeForest.roots[1]!.missingParentId).toBe("agt_never_seen");
  });

  it("never classifies stale or non-live running snapshots as running and preserves stale attention", () => {
    const staleRunning = makeAgent({
      id: "agt_stale_run",
      status: "running",
      snapshot: "stale",
      execution: "unconfirmed",
    });
    const staleSneaky = makeAgent({
      id: "agt_stale_sneaky",
      status: "running",
      snapshot: "stale",
      execution: "running",
    });
    const noneRunning = makeAgent({
      id: "agt_none_run",
      status: "idle",
      snapshot: "none",
      execution: "running",
    });
    const staleActiveTurnIdle = makeAgent({
      id: "agt_stale_turn",
      status: "idle",
      snapshot: "stale",
      execution: "running",
    });
    const stalePermission = makeAgent({
      id: "agt_stale_perm",
      status: "running",
      snapshot: "stale",
      execution: "permission",
      pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Approve", description: null }],
      pendingPermissionCount: 1,
    });
    const staleIdle = makeAgent({
      id: "agt_stale_idle",
      status: "idle",
      snapshot: "stale",
      execution: "idle",
    });

    expect(classifyFleetHealth(staleRunning)).toBe("unconfirmed");
    expect(classifyFleetHealth(staleSneaky)).toBe("unconfirmed");
    expect(classifyFleetHealth(noneRunning)).toBe("unconfirmed");
    expect(classifyFleetHealth(staleActiveTurnIdle)).toBe("unconfirmed");
    expect(classifyFleetHealth(stalePermission)).toBe("attention");
    expect(classifyFleetHealth(staleIdle)).toBe("idle");

    const forest = buildFleetForest([staleRunning, staleSneaky, noneRunning, staleActiveTurnIdle, stalePermission, staleIdle]);
    expect(forest.counts.runningCount).toBe(0);
    expect(forest.counts.unconfirmedCount).toBe(4);
    expect(forest.counts.attentionCount).toBe(1);
    expect(forest.counts.idleCount).toBe(1);

    const runningOnly = buildFleetForest([staleRunning, staleSneaky, noneRunning, staleActiveTurnIdle, stalePermission, staleIdle], { filter: "running" });
    expect(runningOnly.roots).toHaveLength(0);
    const attentionOnly = buildFleetForest([staleRunning, stalePermission, staleIdle], { filter: "attention" });
    expect(attentionOnly.roots.map((node) => node.agent.id)).toEqual(["agt_stale_perm"]);
  });

  it("filters by running, attention, unlinked, and search query while preserving ancestor paths", () => {
    const root = makeAgent({
      id: "agt_root",
      title: "Sprint Coordinator",
      status: "idle",
      execution: "idle",
      linkedTask: { taskId: "tsk_root", taskTitle: "Main Sprint", kind: "association" },
    });
    const childRunning = makeAgent({
      id: "agt_child_run",
      title: "Backend Worker",
      status: "running",
      execution: "running",
      branch: "feat/fleet",
      parentAgentId: "agt_root",
    });
    const childDone = makeAgent({
      id: "agt_child_done",
      title: "Doc Reviewer",
      status: "idle",
      execution: "finished_turn",
      parentAgentId: "agt_root",
    });

    const runningForest = buildFleetForest([root, childRunning, childDone], { filter: "running" });
    expect(runningForest.roots).toHaveLength(1);
    expect(runningForest.roots[0]!.agent.id).toBe("agt_root");
    expect(runningForest.roots[0]!.matched).toBe(false);
    expect(runningForest.roots[0]!.children.map((node) => node.agent.id)).toEqual(["agt_child_run"]);
    expect(runningForest.roots[0]!.children[0]!.matched).toBe(true);

    const attentionForest = buildFleetForest([root, childRunning, childDone], { filter: "attention" });
    expect(attentionForest.roots[0]!.children.map((node) => node.agent.id)).toEqual(["agt_child_done"]);

    const unlinkedForest = buildFleetForest([root, childRunning, childDone], { filter: "unlinked" });
    expect(unlinkedForest.roots[0]!.matched).toBe(false);
    expect(unlinkedForest.roots[0]!.children).toHaveLength(2);

    const branchSearch = buildFleetForest([root, childRunning, childDone], { query: "feat/fleet" });
    expect(branchSearch.roots[0]!.children.map((node) => node.agent.id)).toEqual(["agt_child_run"]);
  });
});
