import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { HostSchedulesDto } from "@shared/dto/schedules.js";
import type { ScheduleRecordRaw } from "../server/paseo/schedule-session.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("MCP and Admin REST compact list modes and filters", () => {
  it("supports connectionId, includeAgents, includeClosedAgents, and summary on list_connections (MCP + REST)", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const runToken = await createRunToken(desk, auth, "conn_scope");

    const systemPrompt = `Host policy ${"x".repeat(400)}`;
    const liveRes = await human(desk, auth, "POST", "/api/connections", {
      name: "primary-host",
      url: "ws://127.0.0.1:6767/ws",
      injectFolioMcp: true,
      systemPrompt,
    });
    expect(liveRes.status).toBe(201);
    const liveId = ((await liveRes.json()) as { connection: { id: string } }).connection.id;

    const now = "2026-12-23T01:00:00.000Z";
    const closedAgents: NormalizedAgent[] = Array.from({ length: 25 }, (_, i) => ({
      id: `agt_closed_${i}`,
      title: `Closed session ${i} ${"detail ".repeat(15)}`,
      provider: "omp/test",
      model: "m-closed",
      cwd: `/work/closed/${i}`,
      status: "closed",
      activeTurn: null,
      pendingPermissions: [],
      attentionReason: null,
      requiresAttention: false,
      lastError: null,
      archivedAt: now,
      updatedAt: now,
      background: false,
      workspaceId: `ws_c_${i}`,
      parentAgentId: null,
      branch: `branch-${i}`,
      isWorktree: false,
    }));
    session.agents = [
      {
        id: "agt_run",
        title: "Active runner",
        provider: "omp/test",
        model: "m-run",
        cwd: "/work/run",
        status: "running",
        activeTurn: { turnId: "t1", startedAt: now },
        pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "Run", description: "Check" }],
        attentionReason: "permission",
        requiresAttention: true,
        lastError: null,
        archivedAt: null,
        updatedAt: now,
        background: false,
        workspaceId: "ws_run",
        parentAgentId: "agt_parent",
        branch: "feat/a",
        isWorktree: true,
      },
      {
        id: "agt_idle",
        title: "Idle helper",
        provider: "omp/test",
        model: null,
        cwd: "/work/idle",
        status: "idle",
        activeTurn: null,
        pendingPermissions: [],
        attentionReason: null,
        requiresAttention: false,
        lastError: null,
        archivedAt: null,
        updatedAt: now,
        background: true,
        workspaceId: null,
      },
      {
        id: "agt_init",
        title: "Init helper",
        provider: "omp/test",
        model: null,
        cwd: "/work/init",
        status: "initializing",
        activeTurn: null,
        pendingPermissions: [],
        attentionReason: null,
        requiresAttention: false,
        lastError: null,
        archivedAt: null,
        updatedAt: now,
        background: false,
        workspaceId: null,
      },
      {
        id: "agt_err",
        title: "Errored helper",
        provider: "omp/test",
        model: null,
        cwd: "/work/err",
        status: "error",
        activeTurn: null,
        pendingPermissions: [],
        attentionReason: "error",
        requiresAttention: true,
        lastError: "boom",
        archivedAt: null,
        updatedAt: now,
        background: false,
        workspaceId: null,
      },
      {
        id: "agt_unk",
        title: "Unknown helper",
        provider: "omp/test",
        model: null,
        cwd: "/work/unk",
        status: "unknown",
        activeTurn: null,
        pendingPermissions: [],
        attentionReason: null,
        requiresAttention: false,
        lastError: null,
        archivedAt: null,
        updatedAt: now,
        background: false,
        workspaceId: null,
      },
      ...closedAgents,
    ];
    expect((await human(desk, auth, "POST", `/api/connections/${liveId}/watch`, {})).status).toBe(200);
    await waitTick();

    const relayId = "con_relay_compact";
    desk.store.connections.insertConnection({
      id: relayId,
      name: "relay-host",
      url: "wss://relay.example.test/ws?serverId=srv99887766&role=client",
      transport: "relay",
      watch_enabled: 0,
      inject_folio_mcp: 0,
      system_prompt: "secret relay policy",
      relay_security: null,
      server_id: null,
      created_at: now,
      updated_at: now,
      endpoint_generation: 0,
    });

    const expectedCounts = {
      total: 30,
      active: 5,
      running: 1,
      idle: 1,
      initializing: 1,
      error: 1,
      closed: 25,
      unknown: 1,
    };

    // Default compatibility on REST (keeps suggestedUrl, no agentCounts) and MCP.
    const restDefaultRes = await agent(desk, admin, "GET", "/api/agent/v1/connections");
    expect(restDefaultRes.status).toBe(200);
    const restDefaultRaw = await restDefaultRes.text();
    const restDefault = JSON.parse(restDefaultRaw) as { connections: Array<Record<string, unknown>>; suggestedUrl?: string };
    expect(restDefault.suggestedUrl).toBeTruthy();
    const defaultLive = restDefault.connections.find((c) => c.id === liveId)!;
    expect(defaultLive).not.toHaveProperty("agentCounts");
    expect(defaultLive.systemPrompt).toBe(systemPrompt);
    expect((defaultLive.agents as unknown[]).length).toBe(30);

    const mcpDefault = await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", {});
    expect(mcpDefault.connections.find((c) => c.id === liveId)!.agents).toHaveLength(30);
    expect(mcpDefault.connections.find((c) => c.id === liveId)).not.toHaveProperty("agentCounts");

    // connectionId filter (matched + unmatched returns []).
    for (const payload of [
      await restJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/connections?connectionId=${relayId}`),
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: relayId }),
    ]) {
      expect(payload.connections).toHaveLength(1);
      expect(payload.connections[0]!.id).toBe(relayId);
      expect(String(payload.connections[0]!.place)).toMatch(/^Relay /);
    }
    for (const payload of [
      await restJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "/api/agent/v1/connections?connectionId=con_does_not_exist"),
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: "con_does_not_exist" }),
    ]) {
      expect(payload.connections).toEqual([]);
    }

    // includeClosedAgents: false (full host + full AgentView fields + agentCounts)
    for (const payload of [
      await restJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/connections?connectionId=${liveId}&includeClosedAgents=false`),
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: liveId, includeClosedAgents: false }),
    ]) {
      const host = payload.connections[0]!;
      expect(host.agentCounts).toEqual(expectedCounts);
      expect(host.systemPrompt).toBe(systemPrompt);
      const agents = host.agents as Array<Record<string, unknown>>;
      expect(agents).toHaveLength(5);
      expect(agents.every((a) => a.status !== "closed")).toBe(true);
      expect(agents.find((a) => a.id === "agt_run")).toHaveProperty("pendingPermissions");
    }

    // includeAgents: false (omits agents key entirely, ignores includeClosedAgents: true)
    for (const payload of [
      await restJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/connections?connectionId=${liveId}&includeAgents=0&includeClosedAgents=1`),
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: liveId, includeAgents: false, includeClosedAgents: true }),
    ]) {
      const host = payload.connections[0]!;
      expect(host.agentCounts).toEqual(expectedCounts);
      expect(Object.hasOwn(host, "agents")).toBe(false);
    }

    // summary: true (default excludes closed, omits url/hasPassword/hasRelayKey/systemPrompt/nextRetryAt/retryAttempt)
    const restSummaryRes = await agent(desk, admin, "GET", "/api/agent/v1/connections?summary=true");
    expect(restSummaryRes.status).toBe(200);
    const restSummaryRaw = await restSummaryRes.text();
    expect(restSummaryRaw.length).toBeLessThan(restDefaultRaw.length * 0.4);
    for (const payload of [
      JSON.parse(restSummaryRaw) as { connections: Array<Record<string, unknown>> },
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { summary: true }),
    ]) {
      const host = payload.connections.find((c) => c.id === liveId)!;
      expect(Object.keys(host).sort()).toEqual([
        "agentCounts", "agents", "capabilities", "compatWarning", "connection", "defaultChatCwd", "driverType", "freshness",
        "id", "injectFolioMcp", "lastError", "name", "observedAt", "place",
        "retrying", "subscription", "systemPromptLength", "transport", "watchEnabled",
      ].sort());
      expect(host.driverType).toBe("paseo");
      expect(host.capabilities).toMatchObject({ interactiveChat: true, worktree: true });
      expect(host.systemPromptLength).toBe(systemPrompt.length);
      expect(host.agentCounts).toEqual(expectedCounts);
      const agents = host.agents as Array<Record<string, unknown>>;
      expect(agents).toHaveLength(5);
      const runAgent = agents.find((a) => a.id === "agt_run")!;
      expect(Object.keys(runAgent).sort()).toEqual([
        "attentionReason", "branch", "cwd", "execution", "id", "isWorktree",
        "label", "lastError", "model", "parentAgentId", "pendingPermissionCount",
        "provider", "requiresAttention", "status", "title", "updatedAt", "workspaceId",
      ].sort());
      expect(runAgent.pendingPermissionCount).toBe(1);
      expect(runAgent.label).toBe("Waiting for permission handling in Paseo");
      expect(runAgent.label).not.toMatch(CJK);
      expect(runAgent.branch).toBe("feat/a");
      expect(runAgent.isWorktree).toBe(true);
      expect(runAgent.parentAgentId).toBe("agt_parent");
      const relay = payload.connections.find((c) => c.id === relayId)!;
      expect(relay.place).toMatch(/^Relay /);
      expect(relay).not.toHaveProperty("url");
      expect(relay).not.toHaveProperty("systemPrompt");
      expect(relay).not.toHaveProperty("hasPassword");
      expect(relay).not.toHaveProperty("hasRelayKey");
      expect(String(relay.place)).not.toMatch(CJK);
    }

    // summary: true + includeClosedAgents: true
    for (const payload of [
      await restJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/connections?connectionId=${liveId}&summary=true&includeClosedAgents=true`),
      await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: liveId, summary: true, includeClosedAgents: true }),
    ]) {
      expect((payload.connections[0]!.agents as unknown[]).length).toBe(30);
    }

    // summary: true + includeAgents: false
    const summaryNoAgents = await callMcpJson<{ connections: Array<Record<string, unknown>> }>(desk, admin, "list_connections", { connectionId: liveId, summary: true, includeAgents: false });
    expect(Object.hasOwn(summaryNoAgents.connections[0]!, "agents")).toBe(false);

    // Stage token remains forbidden (403)
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/connections?summary=true")).status).toBe(403);
    expect(await callMcpErrorStatus(desk, runToken, "list_connections", { summary: true })).toBe(403);
  });

  it("supports templateId, includePrompts, and summary on list_templates (MCP + REST)", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const runToken = await createRunToken(desk, auth, "tpl_scope");
    const connId = catalogConnectionFor(desk.store);

    const longPrompt = `Detailed instructions ${"P".repeat(1200)}`;
    const longRejectPrompt = `Reject limit guidance ${"R".repeat(500)}`;
    const tpl1Res = await human(desk, auth, "POST", "/api/templates", {
      name: "alpha-tpl",
      description: "Alpha workflow",
      catalogConnectionId: connId,
      maxRejects: 4,
      rejectLimitPrompt: longRejectPrompt,
      archiveAgentOnStageDeliver: true,
      stages: [
        { name: "Plan", kind: "agent", position: 0, promptTemplate: longPrompt, modelCandidates: [{ provider: "omp/test" }], isolateWorkspace: true, autoAdvance: false },
        { name: "Review", kind: "human_only", position: 1, promptTemplate: "Check output", autoAdvance: true },
      ],
    });
    expect(tpl1Res.status).toBe(201);
    const tpl1 = ((await tpl1Res.json()) as { template: { id: string } }).template;

    const tpl2Res = await human(desk, auth, "POST", "/api/templates", {
      name: "beta-tpl",
      catalogConnectionId: connId,
      stages: [{ name: "Run", kind: "agent", position: 0, promptTemplate: longPrompt, modelCandidates: [{ provider: "omp/test" }], autoAdvance: true }],
    });
    expect(tpl2Res.status).toBe(201);

    // Default compatibility
    const restDefaultRaw = await (await agent(desk, admin, "GET", "/api/agent/v1/templates")).text();
    const restDefault = JSON.parse(restDefaultRaw) as { templates: Array<Record<string, unknown>> };
    const defaultTpl1 = restDefault.templates.find((t) => t.id === tpl1.id)!;
    expect(defaultTpl1.rejectLimitPrompt).toBe(longRejectPrompt);
    expect(typeof defaultTpl1.version).toBe("number");
    expect((defaultTpl1.stages as Array<Record<string, unknown>>)[0]!.promptTemplate).toBe(longPrompt);

    // templateId filter (matched + unmatched [])
    for (const payload of [
      await restJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/templates?templateId=${tpl1.id}`),
      await callMcpJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "list_templates", { templateId: tpl1.id }),
    ]) {
      expect(payload.templates).toHaveLength(1);
      expect(payload.templates[0]!.id).toBe(tpl1.id);
      expect(payload.templates[0]!.rejectLimitPrompt).toBe(longRejectPrompt);
      expect((payload.templates[0]!.stages as Array<Record<string, unknown>>)[0]!.promptTemplate).toBe(longPrompt);
    }
    for (const payload of [
      await restJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "/api/agent/v1/templates?templateId=tpl_missing"),
      await callMcpJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "list_templates", { templateId: "tpl_missing" }),
    ]) {
      expect(payload.templates).toEqual([]);
    }

    // summary: false, includePrompts: false (keeps all other template & stage fields via destructuring)
    for (const payload of [
      await restJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/templates?templateId=${tpl1.id}&includePrompts=false`),
      await callMcpJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "list_templates", { templateId: tpl1.id, includePrompts: false }),
    ]) {
      const tpl = payload.templates[0]!;
      expect(Object.hasOwn(tpl, "rejectLimitPrompt")).toBe(false);
      expect(tpl.rejectLimitPromptLength).toBe(longRejectPrompt.length);
      expect(tpl.createdAt).toBeTruthy();
      expect(tpl.version).toBe(defaultTpl1.version);
      const stage0 = (tpl.stages as Array<Record<string, unknown>>)[0]!;
      expect(Object.hasOwn(stage0, "promptTemplate")).toBe(false);
      expect(stage0.promptTemplateLength).toBe(longPrompt.length);
      expect(stage0.modelCandidates).toEqual([{ provider: "omp/test", modeId: null, thinkingOptionId: null }]);
      expect(stage0.allowAgentEditTask).toBe(false);
    }

    // summary: true (default includePrompts: false)
    const restSummaryRaw = await (await agent(desk, admin, "GET", "/api/agent/v1/templates?summary=true")).text();
    expect(restSummaryRaw.length).toBeLessThan(restDefaultRaw.length * 0.6);
    for (const payload of [
      JSON.parse(restSummaryRaw) as { templates: Array<Record<string, unknown>> },
      await callMcpJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "list_templates", { summary: true }),
    ]) {
      const tpl = payload.templates.find((t) => t.id === tpl1.id)!;
      expect(Object.keys(tpl).sort()).toEqual([
        "archiveAgentOnStageDeliver", "archiveWorkspaceOnWorkflowComplete", "catalogConnectionId",
        "description", "id", "maxRejects", "name", "rejectLimitPromptLength",
        "reuseStageAgent", "stageCount", "stages", "updatedAt", "version",
      ].sort());
      expect(tpl.stageCount).toBe(2);
      expect(tpl.rejectLimitPromptLength).toBe(longRejectPrompt.length);
      const stage0 = (tpl.stages as Array<Record<string, unknown>>)[0]!;
      expect(Object.keys(stage0).sort()).toEqual([
        "autoAdvance", "connectionId", "id", "isolateWorkspace",
        "kind", "name", "position", "promptTemplateLength", "provider",
      ].sort());
      expect(stage0.promptTemplateLength).toBe(longPrompt.length);
    }

    // summary: true, includePrompts: true
    const summaryWithPrompts = await callMcpJson<{ templates: Array<Record<string, unknown>> }>(desk, admin, "list_templates", {
      templateId: tpl1.id, summary: true, includePrompts: true,
    });
    expect(summaryWithPrompts.templates[0]!.rejectLimitPrompt).toBe(longRejectPrompt);
    expect(summaryWithPrompts.templates[0]).not.toHaveProperty("rejectLimitPromptLength");
    expect((summaryWithPrompts.templates[0]!.stages as Array<Record<string, unknown>>)[0]!.promptTemplate).toBe(longPrompt);

    // Stage token remains forbidden
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/templates?summary=true")).status).toBe(403);
    expect(await callMcpErrorStatus(desk, runToken, "list_templates", { summary: true })).toBe(403);
  });

  it("supports includePrompts and summary on list_schedules without mutating bridge data or leaking secrets", async () => {
    const session = new FakeSession();
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const runToken = await createRunToken(desk, auth, "sched_scope");

    const connRes = await human(desk, auth, "POST", "/api/connections", { name: "sched-host", url: "ws://127.0.0.1:6767/ws" });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    const secretVal = ["sk", "test", "secretValue9876543210"].join("_");
    const rawPrompt = `Run job with ${secretVal} ${"S".repeat(600)}`;
    const sysPrompt = `Schedule system prompt ${"Y".repeat(300)}`;
    const now = "2026-12-23T01:00:00.000Z";
    session.schedules = [
      {
        id: "sch_1",
        name: "nightly",
        prompt: rawPrompt,
        cadence: { type: "cron", expression: "0 2 * * *", timezone: "Asia/Shanghai" },
        target: {
          type: "new-agent",
          config: {
            provider: "omp/test",
            cwd: "/work/app",
            systemPrompt: sysPrompt,
          },
        },
        status: "active",
        createdAt: now,
        updatedAt: now,
        nextRunAt: now,
        lastRunAt: null,
        pausedAt: null,
        expiresAt: null,
        maxRuns: 10,
      } satisfies ScheduleRecordRaw,
      {
        id: "sch_2",
        name: "existing-agent",
        prompt: `Ping ${"Z".repeat(400)}`,
        cadence: { type: "every", everyMs: 60000 },
        target: { type: "agent", agentId: "agt_1" },
        status: "paused",
        createdAt: now,
        updatedAt: now,
        nextRunAt: null,
        lastRunAt: null,
        pausedAt: now,
        expiresAt: null,
        maxRuns: null,
      } satisfies ScheduleRecordRaw,
    ];
    expect((await human(desk, auth, "POST", `/api/connections/${connId}/watch`, {})).status).toBe(200);
    await waitTick();

    // Default compatibility + capture redacted length
    const restDefaultRaw = await (await agent(desk, admin, "GET", `/api/agent/v1/schedules?connectionId=${connId}`)).text();
    expect(restDefaultRaw).not.toContain(secretVal);
    const restDefault = JSON.parse(restDefaultRaw) as { hosts: HostSchedulesDto[] };
    const defaultSch1 = restDefault.hosts[0]!.schedules.find((s) => s.id === "sch_1")!;
    expect(defaultSch1.promptRedacted).toBe(true);
    const redactedLen = defaultSch1.prompt.length;

    // Unknown connectionId on REST preserves 404 compatibility
    expect((await agent(desk, admin, "GET", "/api/agent/v1/schedules?connectionId=con_missing")).status).toBe(404);

    // Spy on bridge.listAllSchedules to verify shallow-copy immutability
    const origListAll = desk.bridge.listAllSchedules.bind(desk.bridge);
    let capturedHosts: HostSchedulesDto[] | null = null;
    desk.bridge.listAllSchedules = async (id, lang) => {
      capturedHosts = await origListAll(id, lang);
      return capturedHosts;
    };
    try {
      // summary: false, includePrompts: false
      const noPromptsRest = await restJson<{ hosts: Array<{ schedules: Array<Record<string, unknown>> }> }>(
        desk, admin, `/api/agent/v1/schedules?connectionId=${connId}&includePrompts=false`,
      );
      const sch1 = noPromptsRest.hosts[0]!.schedules.find((s) => s.id === "sch_1")!;
      expect(Object.hasOwn(sch1, "prompt")).toBe(false);
      expect(sch1.promptLength).toBe(redactedLen);
      expect(sch1.createdAt).toBe(now);
      expect(sch1.maxRuns).toBe(10);
      const target = sch1.target as { type: string; config: Record<string, unknown> };
      expect(Object.hasOwn(target.config, "systemPrompt")).toBe(false);
      expect(target.config.systemPromptLength).toBe(sysPrompt.length);
      expect(target.config.provider).toBe("omp/test");

      // Original bridge return object was NOT mutated
      const origSch1 = capturedHosts![0]!.schedules.find((s) => s.id === "sch_1")!;
      expect(origSch1.target.type).toBe("new-agent");
      if (origSch1.target.type === "new-agent") {
        expect(origSch1.target.config.systemPrompt).toBe(sysPrompt);
      }

      // summary: true (default includePrompts: false)
      const restSummaryRaw = await (await agent(desk, admin, "GET", `/api/agent/v1/schedules?connectionId=${connId}&summary=true`)).text();
      expect(restSummaryRaw.length).toBeLessThan(restDefaultRaw.length * 0.5);
      for (const payload of [
        JSON.parse(restSummaryRaw) as { hosts: Array<{ schedules: Array<Record<string, unknown>> }> },
        await callMcpJson<{ hosts: Array<{ schedules: Array<Record<string, unknown>> }> }>(desk, admin, "list_schedules", { connectionId: connId, summary: true }),
      ]) {
        const s1 = payload.hosts[0]!.schedules.find((s) => s.id === "sch_1")!;
        expect(Object.keys(s1).sort()).toEqual([
          "cadence", "connectionId", "connectionName", "id", "lastRunAt",
          "name", "nextRunAt", "promptLength", "promptRedacted", "status", "target", "updatedAt",
        ].sort());
        expect(s1.promptLength).toBe(redactedLen);
        expect(s1.promptRedacted).toBe(true);
        const sTarget = s1.target as { type: string; config: Record<string, unknown> };
        expect(Object.hasOwn(sTarget.config, "systemPrompt")).toBe(false);
        expect(sTarget.config.systemPromptLength).toBe(sysPrompt.length);
      }

      // summary: true, includePrompts: true
      const sumWithPrompts = await callMcpJson<{ hosts: Array<{ schedules: Array<Record<string, unknown>> }> }>(
        desk, admin, "list_schedules", { connectionId: connId, summary: true, includePrompts: true },
      );
      const sw1 = sumWithPrompts.hosts[0]!.schedules.find((s) => s.id === "sch_1")!;
      expect(sw1.prompt).toBe(defaultSch1.prompt);
      expect(sw1.prompt).not.toContain(secretVal);
      expect((sw1.target as { config: Record<string, unknown> }).config.systemPrompt).toBe(sysPrompt);
    } finally {
      desk.bridge.listAllSchedules = origListAll;
    }

    // Stage token remains forbidden
    expect((await agent(desk, runToken, "GET", "/api/agent/v1/schedules?summary=true")).status).toBe(403);
    expect(await callMcpErrorStatus(desk, runToken, "list_schedules", { summary: true })).toBe(403);
  });

  it("supports summary, activeOnly, and limit on list_tasks (MCP + REST) and preserves folio_run_ isolation", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const projectRes = await human(desk, auth, "POST", "/api/projects", { name: "compact-tasks" });
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;

    const longDesc = `Findable needle-token-xyz ${"D".repeat(900)}`;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await human(desk, auth, "POST", "/api/tasks", {
        projectId,
        title: `Task ${i}`,
        description: i === 1 ? longDesc : `Ordinary body ${"B".repeat(900)}`,
        acceptanceCriteria: `Criteria ${"C".repeat(300)}`,
        nextAction: `Step ${i}`,
      });
      expect(res.status).toBe(201);
      const id = ((await res.json()) as { task: { id: string } }).task.id;
      ids.push(id);
      desk.store.tasks.updateTask(id, {
        updated_at: `2026-12-23T01:0${i}:00.000Z`,
        ...(i === 3 ? { status: "done", completed_at: `2026-12-23T01:0${i}:00.000Z` } : {}),
        ...(i === 4 ? { status: "closed", closed_at: `2026-12-23T01:0${i}:00.000Z`, close_reason: "obsolete" } : {}),
      });
    }

    // Default compatibility (only { tasks }, no total/hasMore)
    const restDefaultRaw = await (await agent(desk, admin, "GET", `/api/agent/v1/tasks?projectId=${projectId}`)).text();
    const restDefault = JSON.parse(restDefaultRaw) as Record<string, unknown>;
    expect(Object.keys(restDefault)).toEqual(["tasks"]);
    expect((restDefault.tasks as unknown[]).length).toBe(5);
    expect((restDefault.tasks as Array<Record<string, unknown>>)[0]).toHaveProperty("description");
    expect((restDefault.tasks as Array<Record<string, unknown>>)[0]).toMatchObject({ currentStageName: null, currentStageKind: null });

    // summary: true omits body fields while q still matches description
    const restSummaryRaw = await (await agent(desk, admin, "GET", `/api/agent/v1/tasks?projectId=${projectId}&summary=true`)).text();
    expect(restSummaryRaw.length).toBeLessThan(restDefaultRaw.length * 0.45);
    for (const payload of [
      await restJson<{ tasks: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/tasks?projectId=${projectId}&summary=true&q=needle-token-xyz`),
      await callMcpJson<{ tasks: Array<Record<string, unknown>> }>(desk, admin, "list_tasks", { projectId, summary: true, q: "needle-token-xyz" }),
    ]) {
      expect(Object.keys(payload)).toEqual(["tasks"]);
      expect(payload.tasks).toHaveLength(1);
      const t = payload.tasks[0]!;
      expect(t.id).toBe(ids[1]);
      expect(Object.keys(t).sort()).toEqual([
        "closedAt", "completedAt", "createdAt", "currentRunId", "currentStageId",
        "currentStageKind", "currentStageName",
        "id", "nextAction", "priority", "projectId", "projectName", "status",
        "taskType", "taskTypeId", "templateId", "title", "updatedAt", "workflowState",
      ].sort());
      expect(t.currentStageName).toBeNull();
      expect(t.currentStageKind).toBeNull();
      expect(t).not.toHaveProperty("description");
      expect(t).not.toHaveProperty("acceptanceCriteria");
      expect(t).not.toHaveProperty("rejectLimitPrompt");
      expect(t).not.toHaveProperty("closeReason");
    }

    // activeOnly: true excludes done/closed; intersection with status=done returns []
    for (const payload of [
      await restJson<{ tasks: Array<Record<string, unknown>> }>(desk, admin, `/api/agent/v1/tasks?projectId=${projectId}&activeOnly=true&summary=true`),
      await callMcpJson<{ tasks: Array<Record<string, unknown>> }>(desk, admin, "list_tasks", { projectId, activeOnly: true, summary: true }),
    ]) {
      expect(payload.tasks.map((t) => t.id)).toEqual([ids[2], ids[1], ids[0]]);
    }
    const doneAndActive = await callMcpJson<{ tasks: Array<Record<string, unknown>> }>(desk, admin, "list_tasks", {
      projectId, status: "done", activeOnly: true,
    });
    expect(doneAndActive.tasks).toEqual([]);

    // limit slices in order and returns total + hasMore
    for (const payload of [
      await restJson<{ tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean }>(desk, admin, `/api/agent/v1/tasks?projectId=${projectId}&activeOnly=true&limit=2&summary=true`),
      await callMcpJson<{ tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean }>(desk, admin, "list_tasks", { projectId, activeOnly: true, limit: 2, summary: true }),
    ]) {
      expect(payload.total).toBe(3);
      expect(payload.hasMore).toBe(true);
      expect(payload.tasks.map((t) => t.id)).toEqual([ids[2], ids[1]]);
    }
    const exactLimit = await callMcpJson<{ tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean }>(desk, admin, "list_tasks", {
      projectId, activeOnly: true, limit: 3, summary: true,
    });
    expect(exactLimit.total).toBe(3);
    expect(exactLimit.hasMore).toBe(false);

    // folio_run_ on GET /api/agent/v1/tasks stays strictly isolated to own task
    const { token: runToken, taskId: ownTaskId } = await createRunTokenWithTask(desk, auth, "own_task_scope");
    const runView = await restJson<{ tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean }>(
      desk, runToken, `/api/agent/v1/tasks?projectId=${projectId}&summary=true&limit=10`,
    );
    expect(runView.total).toBe(1);
    expect(runView.hasMore).toBe(false);
    expect(runView.tasks.map((t) => t.id)).toEqual([ownTaskId]);
    expect(runView.tasks[0]).not.toHaveProperty("description");
    expect(runView.tasks[0]).toMatchObject({ currentStageName: "Run", currentStageKind: "agent" });

    // Full and summary views project currentStageName and currentStageKind for agent and human_only stages in one batch query
    const fullOwnView = await restJson<{ tasks: Array<Record<string, unknown>> }>(
      desk, admin, `/api/agent/v1/tasks?q=own_task_scope`,
    );
    expect(fullOwnView.tasks).toHaveLength(1);
    expect(fullOwnView.tasks[0]).toMatchObject({ id: ownTaskId, currentStageName: "Run", currentStageKind: "agent" });
    const mcpOwnSummary = await callMcpJson<{ tasks: Array<Record<string, unknown>> }>(
      desk, admin, "list_tasks", { q: "own_task_scope", summary: true },
    );
    expect(mcpOwnSummary.tasks).toHaveLength(1);
    expect(mcpOwnSummary.tasks[0]).toMatchObject({ id: ownTaskId, currentStageName: "Run", currentStageKind: "agent" });

    const runInvalid = await agent(desk, runToken, "GET", "/api/agent/v1/tasks?limit=0");
    expect(runInvalid.status).toBe(400);

    desk.store.tasks.updateTask(ownTaskId, { status: "closed", closed_at: "2026-12-23T02:00:00.000Z", updated_at: "2026-12-23T02:00:00.000Z" });
    const runActiveOnly = await restJson<{ tasks: Array<Record<string, unknown>> }>(
      desk, runToken, "/api/agent/v1/tasks?activeOnly=true",
    );
    expect(runActiveOnly.tasks).toEqual([]);
  });

  it("rejects null, empty, whitespace, wrong-type, and out-of-range parameters with 400 bad_field in English", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);

    // Boolean params (MCP)
    for (const [tool, field] of [
      ["list_connections", "summary"],
      ["list_connections", "includeAgents"],
      ["list_connections", "includeClosedAgents"],
      ["list_templates", "summary"],
      ["list_templates", "includePrompts"],
      ["list_schedules", "summary"],
      ["list_schedules", "includePrompts"],
      ["list_tasks", "summary"],
      ["list_tasks", "activeOnly"],
    ] as const) {
      for (const bad of [null, "", "true", "false", 1, 0]) {
        const err = await callMcpError(desk, admin, tool, { [field]: bad });
        expect(err.status, `${tool}.${field}=${JSON.stringify(bad)}`).toBe(400);
        expect(err.code).toBe("bad_field");
        expect(err.message).toBe(`${field} must be true or false.`);
        expect(err.message).not.toMatch(CJK);
      }
    }

    // Boolean params (REST)
    for (const [path, field] of [
      ["/api/agent/v1/connections", "summary"],
      ["/api/agent/v1/connections", "includeAgents"],
      ["/api/agent/v1/connections", "includeClosedAgents"],
      ["/api/agent/v1/templates", "summary"],
      ["/api/agent/v1/templates", "includePrompts"],
      ["/api/agent/v1/schedules", "summary"],
      ["/api/agent/v1/schedules", "includePrompts"],
      ["/api/agent/v1/tasks", "summary"],
      ["/api/agent/v1/tasks", "activeOnly"],
    ] as const) {
      for (const bad of ["", "yes", "2", "TRUE"]) {
        const res = await agent(desk, admin, "GET", `${path}?${field}=${encodeURIComponent(bad)}`);
        expect(res.status, `${path}?${field}=${bad}`).toBe(400);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe("bad_field");
        expect(body.error.message).toBe(`${field} must be true or false.`);
        expect(body.error.message).not.toMatch(CJK);
      }
    }

    // ID params (MCP + REST)
    for (const [tool, path, field] of [
      ["list_connections", "/api/agent/v1/connections", "connectionId"],
      ["list_templates", "/api/agent/v1/templates", "templateId"],
    ] as const) {
      for (const bad of [null, "", "   ", 123]) {
        const err = await callMcpError(desk, admin, tool, { [field]: bad });
        expect(err.status, `${tool}.${field}=${JSON.stringify(bad)}`).toBe(400);
        expect(err.code).toBe("bad_field");
        expect(err.message).toBe(`${field} must be a non-empty string.`);
        expect(err.message).not.toMatch(CJK);
      }
      for (const bad of ["", "   "]) {
        const res = await agent(desk, admin, "GET", `${path}?${field}=${encodeURIComponent(bad)}`);
        expect(res.status, `${path}?${field}=${JSON.stringify(bad)}`).toBe(400);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe("bad_field");
        expect(body.error.message).toBe(`${field} must be a non-empty string.`);
        expect(body.error.message).not.toMatch(CJK);
      }
    }

    // limit param (MCP + REST)
    for (const bad of [null, "", "10", 0, -1, 1.5, 201]) {
      const err = await callMcpError(desk, admin, "list_tasks", { limit: bad });
      expect(err.status, `list_tasks.limit=${JSON.stringify(bad)}`).toBe(400);
      expect(err.code).toBe("bad_field");
      expect(err.message).toBe("limit must be an integer from 1 to 200.");
      expect(err.message).not.toMatch(CJK);
    }
    for (const bad of ["", "0", "01", "-1", "1.5", "201", "abc", " 5 "]) {
      const res = await agent(desk, admin, "GET", `/api/agent/v1/tasks?limit=${encodeURIComponent(bad)}`);
      expect(res.status, `REST limit=${JSON.stringify(bad)}`).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("bad_field");
      expect(body.error.message).toBe("limit must be an integer from 1 to 200.");
      expect(body.error.message).not.toMatch(CJK);
    }
  });
});

function waitTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

async function issueAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "compact-admin" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function createRunToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, title: string): Promise<string> {
  return (await createRunTokenWithTask(desk, auth, title)).token;
}

async function createRunTokenWithTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, title: string): Promise<{ token: string; taskId: string }> {
  const connectionId = catalogConnectionFor(desk.store);
  const projectRes = await human(desk, auth, "POST", "/api/projects", {
    name: `proj-${title}`,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(projectRes.status).toBe(201);
  const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
  const tplRes = await human(desk, auth, "POST", "/api/templates", {
    name: `tpl-${title}`,
    catalogConnectionId: connectionId,
    stages: [{ name: "Run", position: 0, kind: "agent", autoAdvance: true, promptTemplate: "Do it", modelCandidates: [{ provider: "omp/test" }] }],
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
  const taskRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(taskRes.status).toBe(201);
  const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
  expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const task = desk.store.tasks.getTask(taskId)!;
  return { token: bindRunToken(desk.store, task.current_run_id!), taskId };
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function restJson<T>(desk: OpenedFolio, token: string, pathname: string): Promise<T> {
  const res = await agent(desk, token, "GET", pathname);
  expect(res.status, pathname).toBe(200);
  return (await res.json()) as T;
}

async function callMcpRaw(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
}

async function callMcpJson<T>(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<T> {
  const body = await callMcpRaw(desk, token, name, args);
  expect(body.result?.isError, body.result?.content?.[0]?.text).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as T;
}

async function callMcpError(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; code: string; message: string }> {
  const body = await callMcpRaw(desk, token, name, args);
  expect(body.result?.isError, `${name} expected error`).toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as { status: number; code: string; message: string };
}

async function callMcpErrorStatus(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<number> {
  return (await callMcpError(desk, token, name, args)).status;
}
