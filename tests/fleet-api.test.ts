import { afterEach, describe, expect, it } from "vitest";
import { mergePreservedAgentMetadata, normalizeAgent } from "../server/paseo/normalize.js";
import { authed, boot, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function setupDesk(session: FakeSession) {
  const desk = await boot({ session });
  opened.push({ root: desk.root, close: () => desk.close() });
  const auth = await login(desk.app, desk.passphrase);
  return { desk, auth };
}

describe("Paseo snapshot normalization and Fleet API", () => {
  it("extracts parent-child labels, usage, branch, worktree, and preserves checkout across upserts", () => {
    const initial = normalizeAgent(
      {
        id: "agt_child",
        title: "Child Worker",
        provider: "codex",
        model: "gpt-5",
        cwd: "/work/.paseo/worktrees/abc/feat-fleet",
        status: "running",
        workspaceId: "ws_wt_1",
        labels: {
          "paseo.parent-agent-id": " agt_parent ",
          "paseo.parent-server-id": "srv_main",
        },
        pendingPermissions: [{ id: "perm_1", name: "shell", kind: "tool", title: "Run build" }],
        lastUsage: {
          inputTokens: 1200,
          outputTokens: 300,
          contextWindowUsedTokens: 15_000,
          contextWindowMaxTokens: 200_000,
        },
        updatedAt: "2026-12-22T00:10:00.000Z",
      },
      {
        projectName: "Folio",
        checkout: {
          currentBranch: "feat/live-fleet-tree-and-promote",
          isPaseoOwnedWorktree: true,
          mainRepoRoot: "/work/folio",
        },
      },
    );

    expect(initial.parentAgentId).toBe("agt_parent");
    expect(initial.parentServerId).toBe("srv_main");
    expect(initial.branch).toBe("feat/live-fleet-tree-and-promote");
    expect(initial.isWorktree).toBe(true);
    expect(initial.pendingPermissions).toHaveLength(1);
    expect(initial.lastUsage?.contextWindowUsedTokens).toBe(15_000);
    expect(initial.lastUsage?.contextWindowMaxTokens).toBe(200_000);

    // Incremental agent_update has no project payload; checkout metadata must stay intact for same cwd/workspace
    const updated = mergePreservedAgentMetadata(
      initial,
      normalizeAgent({
        id: "agt_child",
        title: "Child Worker",
        provider: "codex",
        model: "gpt-5",
        cwd: "/work/.paseo/worktrees/abc/feat-fleet",
        workspaceId: "ws_wt_1",
        status: "idle",
        labels: { "paseo.parent-agent-id": "agt_parent" },
      }),
    );
    expect(updated.branch).toBe("feat/live-fleet-tree-and-promote");
    expect(updated.isWorktree).toBe(true);
    expect(updated.status).toBe("idle");

    // Normal non-worktree git repo where worktreeRoot === mainRepoRoot must NOT be tagged isWorktree
    const regularGit = normalizeAgent(
      { id: "agt_normal_git", cwd: "/work/folio", status: "idle" },
      {
        projectName: "Folio",
        checkout: {
          currentBranch: "main",
          isPaseoOwnedWorktree: false,
          worktreeRoot: "/work/folio",
          mainRepoRoot: "/work/folio",
        },
      },
    );
    expect(regularGit.branch).toBe("main");
    expect(regularGit.isWorktree).toBeUndefined();
  });

  it("exposes topology metadata, stays honest on disconnect, serves read-only redacted activity, and reflects promoted task associations", async () => {
    const session = new FakeSession();
    session.serverId = "srv_local";
    const parent = sampleAgent({
      id: "agt_coord",
      title: "Coordinator",
      status: "running",
      activeTurn: { turnId: "turn_1", startedAt: "2026-12-22T00:00:00.000Z" },
      lastUsage: {
        inputTokens: 500,
        cachedInputTokens: null,
        outputTokens: 100,
        totalCostUsd: null,
        contextWindowUsedTokens: 12_000,
        contextWindowMaxTokens: 128_000,
      },
    });
    const child = sampleAgent({
      id: "agt_sub_1",
      title: "Implement Fleet Tree",
      status: "running",
      activeTurn: { turnId: "turn_2", startedAt: "2026-12-22T00:01:00.000Z" },
      cwd: "/work/.paseo/worktrees/sub/feat-fleet",
      branch: "feat/fleet",
      isWorktree: true,
      labels: {
        "paseo.parent-agent-id": "agt_coord",
        "paseo.parent-server-id": "srv_local",
      },
      pendingPermissions: [{ id: "p_1", name: "shell", kind: "tool", title: "Run tests", description: null }],
    });
    session.agents = [parent, child];
    session.timelineItems.set("agt_sub_1", [
      { type: "user_message", text: "Build fleet tree", timestamp: "2026-12-22T00:01:00.000Z" },
      { type: "tool_call", text: "secret tool output must stay hidden", timestamp: "2026-12-22T00:01:05.000Z" },
      { type: "reasoning", text: "internal reasoning must stay hidden", timestamp: "2026-12-22T00:01:06.000Z" },
      { type: "assistant_message", text: "Done with secret super-daemon-pass", timestamp: "2026-12-22T00:02:00.000Z" },
    ]);

    const { desk, auth } = await setupDesk(session);
    const createConn = await desk.app.request(
      "http://localhost/api/connections",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "Mac Host", url: "ws://127.0.0.1:6767/ws", password: "super-daemon-pass" }),
      }),
    );
    expect(createConn.status).toBe(201);
    const { connection } = (await createConn.json()) as { connection: { id: string } };

    // Watch connection -> live snapshots
    const watchRes = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/watch`,
      authed(auth, { method: "POST", body: "{}" }),
    );
    expect(watchRes.status).toBe(200);

    const listLive = await desk.app.request("http://localhost/api/connections", authed(auth));
    expect(listLive.status).toBe(200);
    const liveBody = (await listLive.json()) as { connections: Array<{ id: string; freshness: string; agents: Array<Record<string, unknown>> }> };
    const liveChild = liveBody.connections[0]!.agents.find((agent) => agent.id === "agt_sub_1")!;
    expect(liveChild).toMatchObject({
      parentAgentId: "agt_coord",
      parentServerId: "srv_local",
      branch: "feat/fleet",
      isWorktree: true,
      pendingPermissionCount: 1,
      snapshot: "live",
      execution: "permission",
      linkedTask: null,
    });
    const liveCoord = liveBody.connections[0]!.agents.find((agent) => agent.id === "agt_coord")!;
    expect(liveCoord).toMatchObject({
      contextUsedTokens: 12_000,
      contextMaxTokens: 128_000,
      snapshot: "live",
      execution: "running",
    });

    // Activity preview requires auth
    const unauthActivity = await desk.app.request(`http://localhost/api/connections/${connection.id}/agents/agt_sub_1/activity`);
    expect(unauthActivity.status).toBe(401);

    // Activity preview when live returns only user/assistant messages with daemon secrets redacted
    const activityRes = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_sub_1/activity?limit=8`,
      authed(auth),
    );
    expect(activityRes.status).toBe(200);
    const activity = (await activityRes.json()) as { freshness: string; entries: Array<{ role: string; text: string }> };
    expect(activity.freshness).toBe("live");
    expect(activity.entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(activity.entries[1]!.text).not.toContain("super-daemon-pass");
    expect(JSON.stringify(activity)).not.toContain("secret tool output");
    expect(JSON.stringify(activity)).not.toContain("internal reasoning");

    // Missing agent returns 404
    const missingActivity = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_missing/activity`,
      authed(auth),
    );
    expect(missingActivity.status).toBe(404);

    // Promote to formal Folio task + associate live session
    const projectsRes = await desk.app.request("http://localhost/api/projects", authed(auth));
    const { projects } = (await projectsRes.json()) as { projects: Array<{ id: string }> };
    const projectId = projects[0]!.id;

    const createTaskRes = await desk.app.request(
      "http://localhost/api/tasks",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({
          projectId,
          title: "Implement Fleet Tree",
          description: "Promoted from agt_sub_1",
        }),
      }),
    );
    expect(createTaskRes.status).toBe(201);
    const { task } = (await createTaskRes.json()) as { task: { id: string; title: string } };

    const assocRes = await desk.app.request(
      `http://localhost/api/tasks/${task.id}/associations`,
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ connectionId: connection.id, agentId: "agt_sub_1" }),
      }),
    );
    expect(assocRes.status).toBe(201);

    // Connections API immediately reflects linkedTask on the promoted agent
    const afterPromote = await desk.app.request("http://localhost/api/connections", authed(auth));
    const afterBody = (await afterPromote.json()) as { connections: Array<{ agents: Array<Record<string, unknown>> }> };
    const linkedChild = afterBody.connections[0]!.agents.find((agent) => agent.id === "agt_sub_1")!;
    expect(linkedChild.linkedTask).toEqual({
      taskId: task.id,
      taskTitle: "Implement Fleet Tree",
      kind: "association",
    });

    // Disconnect -> never fabricate running; activity endpoint honestly refuses with 409 not_live
    await desk.app.request(
      `http://localhost/api/connections/${connection.id}/unwatch`,
      authed(auth, { method: "POST", body: "{}" }),
    );
    const staleList = await desk.app.request("http://localhost/api/connections", authed(auth));
    const staleBody = (await staleList.json()) as { connections: Array<{ freshness: string; agents: Array<Record<string, unknown>> }> };
    expect(staleBody.connections[0]!.freshness).toBe("stale");
    const staleCoord = staleBody.connections[0]!.agents.find((agent) => agent.id === "agt_coord")!;
    expect(staleCoord.snapshot).toBe("stale");
    expect(staleCoord.execution).toBe("unconfirmed");

    const staleActivity = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_sub_1/activity`,
      authed(auth),
    );
    expect(staleActivity.status).toBe(409);
  });

  it("refuses activity preview with 409 on pre-poll disconnect and mid-flight disconnect, and defaults empty limit to 8", async () => {
    const session = new FakeSession();
    session.serverId = "srv_live";
    session.agents = [sampleAgent({ id: "agt_1", title: "Live Worker", status: "running" })];
    session.timelineItems.set("agt_1", [
      { type: "user_message", text: "First prompt", timestamp: "2026-12-22T00:01:00.000Z" },
      { type: "assistant_message", text: "First reply", timestamp: "2026-12-22T00:02:00.000Z" },
    ]);

    const { desk, auth } = await setupDesk(session);
    const created = await desk.app.request(
      "http://localhost/api/connections",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "Live Host", url: "ws://127.0.0.1:6767/ws" }),
      }),
    );
    const { connection } = (await created.json()) as { connection: { id: string } };
    await desk.app.request(`http://localhost/api/connections/${connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }));

    // Empty ?limit= defaults to 8 (not 1) -> returns both entries
    const emptyLimitRes = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_1/activity?limit=`,
      authed(auth),
    );
    expect(emptyLimitRes.status).toBe(200);
    const emptyLimitBody = (await emptyLimitRes.json()) as { entries: unknown[] };
    expect(emptyLimitBody.entries).toHaveLength(2);

    // Mid-flight disconnect during timeline read must refuse with 409 not_live
    const originalRead = session.readAgentTimelineExcerpt.bind(session);
    session.readAgentTimelineExcerpt = async (agentId, limits) => {
      const result = await originalRead(agentId, limits);
      session.state = { status: "disconnected", reason: "socket dropped" };
      return result;
    };
    const midFlight = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_1/activity`,
      authed(auth),
    );
    expect(midFlight.status).toBe(409);

    // Pre-poll disconnect (session.state disconnected before poll ticks) must also refuse with 409
    session.readAgentTimelineExcerpt = originalRead;
    const prePoll = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_1/activity`,
      authed(auth),
    );
    expect(prePoll.status).toBe(409);
  });

  it("maps mid-flight disconnect throws to 409 not_live while preserving 502 on live transport failures", async () => {
    const session = new FakeSession();
    session.serverId = "srv_live";
    session.agents = [sampleAgent({ id: "agt_1", title: "Live Worker", status: "running" })];

    const { desk, auth } = await setupDesk(session);
    const created = await desk.app.request(
      "http://localhost/api/connections",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "Live Host", url: "ws://127.0.0.1:6767/ws" }),
      }),
    );
    const { connection } = (await created.json()) as { connection: { id: string } };
    await desk.app.request(`http://localhost/api/connections/${connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }));

    // Throwing while still connected stays 502 paseo_unavailable
    session.readAgentTimelineExcerpt = async () => {
      throw new Error("upstream RPC timed out");
    };
    const liveError = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_1/activity`,
      authed(auth),
    );
    expect(liveError.status).toBe(502);
    expect(((await liveError.json()) as { error: { code: string } }).error.code).toBe("paseo_unavailable");

    // Throwing because the host disconnected mid-flight must map to 409 not_live
    session.readAgentTimelineExcerpt = async () => {
      session.state = { status: "disconnected", reason: "socket closed mid-read" };
      throw new Error("WebSocket closed");
    };
    const disconnectError = await desk.app.request(
      `http://localhost/api/connections/${connection.id}/agents/agt_1/activity`,
      authed(auth),
    );
    expect(disconnectError.status).toBe(409);
    expect(((await disconnectError.json()) as { error: { code: string } }).error.code).toBe("not_live");
  });

  it("accepts promoted task titles up to 160 chars and rejects 161+ chars with 400", async () => {
    const session = new FakeSession();
    const { desk, auth } = await setupDesk(session);
    const projectsRes = await desk.app.request("http://localhost/api/projects", authed(auth));
    const { projects } = (await projectsRes.json()) as { projects: Array<{ id: string }> };
    const projectId = projects[0]!.id;

    const okRes = await desk.app.request(
      "http://localhost/api/tasks",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ projectId, title: "a".repeat(160), description: "ok" }),
      }),
    );
    expect(okRes.status).toBe(201);

    const tooLongRes = await desk.app.request(
      "http://localhost/api/tasks",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ projectId, title: "a".repeat(161), description: "too long" }),
      }),
    );
    expect(tooLongRes.status).toBe(400);
  });
});
