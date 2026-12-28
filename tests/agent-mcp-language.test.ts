import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import { fieldLabelEn } from "../shared/errors/labels.js";
import { legacyCliEnvWarning } from "../shared/env-contract.js";
import { handleStdioMessage } from "../cli/mcp.js";
import { callTool as callStdioTool, discoverTools, tools as legacyStdioTools, type ToolEnv } from "../cli/mcp-tools.js";
import { migrateTaskTemplate } from "../server/domain/template-migration.js";
import { migrateTemplateTasks } from "../server/domain/template-batch-migration.js";
import { HttpError } from "../server/errors.js";
import type { OpenedFolio } from "../server/open.js";
import { explainConnectError } from "../server/paseo/explain.js";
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

type StageFlags = {
  allowAgentEditTask?: boolean;
  allowAgentSpawnTasks?: boolean;
  allowAgentEditFutureStages?: boolean;
  allowAgentSubmitSetupProposal?: boolean;
  allowAgentDispatch?: boolean;
};

type ListedTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

describe("agent MCP English contract (§91)", () => {
  it("exposes zero CJK descriptions and flat object schemas across admin and every stage-token variant", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    const projectRes = await human(desk, auth, "POST", "/api/projects", {
      name: "英文契约项目",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/app",
    });
    expect(projectRes.status).toBe(201);
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const admin = await issueAdminToken(desk, auth);

    const variants: Array<{ name: string; later: boolean; flags: StageFlags }> = [
      { name: "run_base", later: false, flags: {} },
      { name: "run_with_reject", later: true, flags: {} },
      { name: "run_with_edit_task", later: false, flags: { allowAgentEditTask: true } },
      { name: "run_with_spawn_tasks", later: false, flags: { allowAgentSpawnTasks: true } },
      { name: "run_with_edit_future_stages", later: false, flags: { allowAgentEditFutureStages: true } },
      { name: "run_with_setup_proposal", later: false, flags: { allowAgentSubmitSetupProposal: true } },
      { name: "run_with_dispatch", later: false, flags: { allowAgentDispatch: true } },
      {
        name: "run_all_enabled",
        later: true,
        flags: {
          allowAgentEditTask: true,
          allowAgentSpawnTasks: true,
          allowAgentEditFutureStages: true,
          allowAgentSubmitSetupProposal: true,
          allowAgentDispatch: true,
        },
      },
    ];

    const tokens: Array<[string, string]> = [["admin", admin]];
    for (const variant of variants) {
      tokens.push([variant.name, await stageToken(desk, auth, projectId, connectionId, variant.name, variant.later, variant.flags)]);
    }

    for (const [label, token] of tokens) {
      const headerSets: Array<Record<string, string>> = [{}, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }];
      for (const extraHeaders of headerSets) {
        const catalog = await listMcpTools(desk, token, extraHeaders);
        expect(catalog.length, label).toBeGreaterThan(0);
        expect(catalog.find((tool) => tool.name === "add_comment")?.inputSchema, label).toMatchObject({
          properties: { body: { type: "string", maxLength: 20000, description: "Comment body (1 to 20000 UTF-16 code units after trimming leading and trailing whitespace). Use this for code references, log evidence, technical designs, and implementation details." } },
          required: label === "admin" ? ["body", "taskId"] : ["body"],
        });
        for (const tool of catalog) {
          expect(tool.description ?? "", `${label}.${tool.name}.description`).not.toMatch(CJK);
          assertNoCjkDescriptions(tool.inputSchema, `${label}.${tool.name}.inputSchema`);
          assertFlatSchema(tool.inputSchema, `${label}.${tool.name}.inputSchema`);
        }
      }
    }

    const adminCatalog = await listMcpTools(desk, admin);
    const setupTask = adminCatalog.find((tool) => tool.name === "create_setup_task");
    const setupLang = (setupTask?.inputSchema.properties as Record<string, { description?: string }>)?.language;
    expect(setupLang?.description).toContain("zh-CN");
  });

  it("keeps stdio MCP fallback schemas, errors, default note, and deprecation warnings in English", async () => {
    for (const tool of legacyStdioTools) {
      expect(tool.description, `stdio.${tool.name}`).not.toMatch(CJK);
    }

    const envWarning = legacyCliEnvWarning({ DESK_URL: "http://127.0.0.1:47321", DESK_TOKEN: ["tok", "val"].join("_") });
    expect(envWarning).toBeTruthy();
    expect(envWarning).not.toMatch(CJK);
    expect(envWarning).toMatch(/deprecated/i);
    expect(envWarning).toContain("DESK_URL");
    expect(envWarning).toContain("DESK_TOKEN");
    expect(envWarning).toContain("FOLIO_BASE_URL");
    expect(envWarning).toContain("FOLIO_TOKEN");
    expect(envWarning).toContain("~/.config/folio/config.json");

    const warnings: string[] = [];
    const downEnv: ToolEnv = {
      base: "http://folio.test",
      token: ["admin", "legacy", "test"].join("_"),
      warn: (message) => warnings.push(message),
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } }),
    };
    await discoverTools(downEnv);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toMatch(CJK);
    expect(warnings[0]).toMatch(/deprecated/i);
    expect(warnings[0]).toContain("legacy");
    expect(warnings[0]).toContain("/api/agent/v1/mcp");

    const submitted: Array<Record<string, unknown>> = [];
    const legacyCallWarnings: string[] = [];
    const legacyEnv: ToolEnv = {
      base: "http://folio.test",
      token: ["admin", "calls", "test"].join("_"),
      warn: (message) => legacyCallWarnings.push(message),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/submit")) submitted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ ok: true });
      },
    };
    await callStdioTool("list_my_tasks", {}, legacyEnv);
    await callStdioTool("post_progress", { taskId: "tsk_1", note: "progress" }, legacyEnv);
    await callStdioTool("submit_for_review", { taskId: "tsk_1" }, legacyEnv);
    expect(submitted[0]?.note).toBe("Submitted for review.");
    expect(legacyCallWarnings).toHaveLength(3);
    for (const warning of legacyCallWarnings) {
      expect(warning).not.toMatch(CJK);
      expect(warning).toMatch(/deprecated/i);
      expect(warning).toContain("/api/agent/v1/mcp");
    }

    const replies: string[] = [];
    await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "no/such/method" }), (payload) => replies.push(payload), downEnv);
    const unknownMethod = JSON.parse(replies[0]!) as { error?: { message?: string } };
    expect(unknownMethod.error?.message).toBeTruthy();
    expect(unknownMethod.error?.message).not.toMatch(CJK);

    const runEnv: ToolEnv = {
      base: "http://folio.test",
      token: ["folio_run", "catalog", "test"].join("_"),
      fetchImpl: async () => { throw new Error("down"); },
    };
    await expect(discoverTools(runEnv)).rejects.toThrow(/^(?!.*[\u4e00-\u9fff]).+$/);
    await expect(callStdioTool("list_my_tasks", {}, { base: "http://folio.test", token: "" })).rejects.toThrow(/FOLIO_TOKEN.*DESK_TOKEN/);
    await expect(callStdioTool("mark_done", {}, downEnv)).rejects.toThrow(/^(?!.*[\u4e00-\u9fff]).+$/);
    await expect(callStdioTool("post_progress", { taskId: "tsk_1" }, legacyEnv)).rejects.toThrow(/^(?!.*[\u4e00-\u9fff]).+$/);
  });

  it("maps all required MCP validation field labels to English", () => {
    for (const [label, expected] of [
      ["分发原因", "Dispatch reason"],
      ["答复结论", "Completion summary"],
      ["固定时间点", "Fixed timestamp"],
      ["允许任务分发", "Allow task dispatch"],
      ["创建后立即运行", "Run on create"],
      ["完成后自动归档", "Archive on finish"],
    ] as const) {
      expect(fieldLabelEn(label)).toBe(expected);
    }
  });

  it("returns monolingual English inbox, migration, connection, schedule, setup history, and split startError on Agent REST and MCP while keeping human APIs unchanged", async () => {
    const compatSession = new FakeSession();
    const compatExplained = explainConnectError(new Error("Please update the host: unsupported"));
    Object.assign(compatSession, { compatWarning: compatExplained.hint, compatWarningError: compatExplained });
    const desk = await boot({ session: compatSession });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);

    // Connections: one live (with compat warning + agent snapshot) and one offline relay (with lastError).
    const liveRes = await human(desk, auth, "POST", "/api/connections", { name: "在线宿主机", url: "ws://127.0.0.1:6767/ws", injectFolioMcp: true });
    expect(liveRes.status).toBe(201);
    const liveId = ((await liveRes.json()) as { connection: { id: string } }).connection.id;
    compatSession.agents = [{
      id: "agt_1", title: "中文会话标题", status: "running", cwd: "/work/app", updatedAt: "2026-12-21T00:00:00.000Z",
      provider: "omp/test", model: "m", modeId: null, thinkingOptionId: null, workspaceId: null,
      archivedAt: null, resumable: true, activeTurn: { turnId: "turn_1", startedAt: "2026-12-21T00:00:00.000Z" },
      attentionReason: null, requiresAttention: false, background: false, lastError: null,
      pendingPermissions: [],
    }];
    expect((await human(desk, auth, "POST", `/api/connections/${liveId}/watch`, {})).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const relayId = "con_relay_en";
    const now = "2026-12-21T00:00:00.000Z";
    desk.store.connections.insertConnection({
      id: relayId,
      name: "中继宿主机",
      url: "wss://relay.example.test/ws?serverId=srv12345678&role=client",
      transport: "relay",
      watch_enabled: 0,
      inject_folio_mcp: 0,
      system_prompt: "",
      relay_security: null,
      server_id: null,
      created_at: now,
      updated_at: now,
      endpoint_generation: 0,
    });
    desk.store.connections.updateConnection(relayId, { watch_enabled: 1, updated_at: now });
    await desk.bridge.watch(relayId).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Human connections API stays Chinese by default.
    const humanConns = await (await human(desk, auth, "GET", "/api/connections")).json() as { connections: Array<Record<string, unknown>> };
    const humanLive = humanConns.connections.find((item) => item.id === liveId)!;
    const humanRelay = humanConns.connections.find((item) => item.id === relayId)!;
    expect(String(humanRelay.place)).toContain("中继");
    expect(String(humanLive.compatWarning)).toMatch(CJK);
    expect((humanLive.agents as Array<{ label: string }>)[0]?.label).toMatch(CJK);

    // Agent REST & MCP connections return English even with x-folio-language: zh-CN.
    for (const payload of [
      await (await agent(desk, admin, "GET", "/api/agent/v1/connections", undefined, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" })).json(),
      await callMcpJson(desk, admin, "list_connections", {}, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }),
    ] as Array<{ connections: Array<Record<string, unknown>> }>) {
      const live = payload.connections.find((item) => item.id === liveId)!;
      const relay = payload.connections.find((item) => item.id === relayId)!;
      expect(live.name).toBe("在线宿主机");
      expect((live.agents as Array<{ label: string; title: string }>)[0]?.label).toBe("Running");
      expect((live.agents as Array<{ label: string; title: string }>)[0]?.title).toBe("中文会话标题");
      expect(live.compatWarning).toBeTruthy();
      expect(String(live.compatWarning)).not.toMatch(CJK);
      expect(relay.name).toBe("中继宿主机");
      expect(String(relay.place)).toMatch(/^Relay /);
      expect(String(relay.url)).toMatch(/^Relay /);
      expect(relay.lastError).toBeTruthy();
      expect(relay.lastError).not.toHaveProperty("translations");
      expect((relay.lastError as { message: string }).message).not.toMatch(CJK);
    }

    // Schedules: Agent returns English error for offline host; human keeps Chinese default.
    const humanSchedules = await (await human(desk, auth, "GET", `/api/schedules?connectionId=${relayId}`)).json() as { hosts: Array<{ error: string | null }> };
    expect(humanSchedules.hosts[0]?.error).toMatch(CJK);
    for (const payload of [
      await (await agent(desk, admin, "GET", `/api/agent/v1/schedules?connectionId=${relayId}`, undefined, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" })).json(),
      await callMcpJson(desk, admin, "list_schedules", { connectionId: relayId }, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }),
    ] as Array<{ hosts: Array<{ error: string | null }> }>) {
      expect(payload.hosts[0]?.error).toBe("The host is not connected.");
    }

    // Project, template, task for inbox + migration preview + batch migration.
    const projectRes = await human(desk, auth, "POST", "/api/projects", { name: "中文项目", defaultConnectionId: liveId, defaultCwd: "/work/app" });
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const tplRes = await human(desk, auth, "POST", "/api/templates", {
      name: "中文模板",
      catalogConnectionId: liveId,
      stages: [{ name: "人工确认", kind: "human_only", position: 0, promptTemplate: "请确认", autoAdvance: false }],
    });
    const tpl = ((await tplRes.json()) as { template: { id: string; stages: Array<{ id: string }> } }).template;
    const taskRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "中文任务标题", templateId: tpl.id });
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    desk.store.tasks.updateTask(taskId, { status: "awaiting_review", updated_at: now });

    // Inbox: Human default stays Chinese; Agent REST & MCP return English without detailByLanguage.
    const humanInbox = await (await human(desk, auth, "GET", "/api/inbox")).json() as { items: Array<Record<string, unknown>> };
    expect(humanInbox.items.find((item) => item.taskId === taskId)?.detail).toMatch(CJK);
    for (const payload of [
      await (await agent(desk, admin, "GET", "/api/agent/v1/inbox", undefined, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" })).json(),
      await callMcpJson(desk, admin, "get_inbox", {}, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }),
    ] as Array<{ items: Array<Record<string, unknown>> }>) {
      const entry = payload.items.find((item) => item.taskId === taskId)!;
      expect(entry.title).toBe("中文任务标题");
      expect(entry.projectName).toBe("中文项目");
      expect(entry.detail).toBe("Waiting for human acceptance. A finished turn is not an approval.");
      expect(entry).not.toHaveProperty("detailByLanguage");
    }

    // Template migration preview & batch migration via MCP update_template.
    // Bind the task to the template snapshot so preview produces warnings and batch migration runs.
    const boundTaskRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "中文待迁移任务", templateId: tpl.id });
    const boundTaskId = ((await boundTaskRes.json()) as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${boundTaskId}/start`, {})).status).toBe(200);
    await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      version: 0,
      stages: [{ id: tpl.stages[0]!.id, name: "人工确认新版", kind: "human_only", position: 0, promptTemplate: "新提示", autoAdvance: false }],
    });
    const humanPreview = await (await human(desk, auth, "POST", `/api/tasks/${boundTaskId}/template-migration/preview`, {})).json() as { warnings: string[]; blockingReasons: Array<{ message: string }> };
    expect(humanPreview.warnings.join(" ")).toMatch(CJK);
    for (const preview of [
      await (await agent(desk, admin, "GET", `/api/agent/v1/tasks/${boundTaskId}/template-migration/preview`, undefined, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" })).json(),
      await callMcpJson(desk, admin, "preview_task_template_migration", { taskId: boundTaskId }, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }),
    ] as Array<{ warnings: string[]; blockingReasons: Array<{ message: string }>; skippedItems: Array<{ message: string }> }>) {
      expect(preview).not.toHaveProperty("warningsByLanguage");
      expect(preview.warnings.length).toBeGreaterThan(0);
      for (const warning of preview.warnings) expect(warning).not.toMatch(CJK);
      for (const reason of [...preview.blockingReasons, ...preview.skippedItems]) {
        expect(reason).not.toHaveProperty("messageByLanguage");
        expect(reason.message).not.toMatch(CJK);
      }
    }

    // Also verify blockingReasons on unbound task are monolingual English on Agent REST & MCP.
    const unboundAgentPreview = await (await agent(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/template-migration/preview`, undefined, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" })).json() as { blockingReasons: Array<{ message: string }> };
    expect(unboundAgentPreview.blockingReasons.length).toBeGreaterThan(0);
    expect(unboundAgentPreview.blockingReasons[0]).not.toHaveProperty("messageByLanguage");
    expect(unboundAgentPreview.blockingReasons[0]?.message).not.toMatch(CJK);

    // [B1] migrateTaskTemplate 409 errors return English on Agent REST & MCP (even with zh-CN header)
    // and stay Chinese by default on the human endpoint.
    const humanMigrate409 = await human(desk, auth, "POST", `/api/tasks/${taskId}/template-migration`, { planToken: "wp1_dummy" });
    expect(humanMigrate409.status).toBe(409);
    const humanMigrateErr = await humanMigrate409.json() as { error: { code: string; message: string } };
    expect(humanMigrateErr.error.code).toBe("migration_not_bound");
    expect(humanMigrateErr.error.message).toMatch(CJK);

    const migrateHeaderSets: Array<Record<string, string>> = [{}, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }];
    for (const headers of migrateHeaderSets) {
      const rest409 = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/template-migration`, { planToken: "wp1_dummy" }, headers);
      expect(rest409.status).toBe(409);
      const restBody = await rest409.json() as { error: { code: string; message: string; translations?: unknown } };
      expect(restBody.error.code).toBe("migration_not_bound");
      expect(restBody.error.message).toBe("This task has no workflow snapshot yet. Starting it uses the latest template.");
      expect(restBody.error.message).not.toMatch(CJK);
      expect(restBody.error).not.toHaveProperty("translations");

      const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "migrate_task_template", arguments: { taskId, planToken: "wp1_dummy" } } }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpJson = await mcpRes.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(mcpJson.result?.isError).toBe(true);
      const mcpErr = JSON.parse(mcpJson.result?.content?.[0]?.text ?? "{}") as { status: number; code: string; message: string };
      expect(mcpErr).toEqual({
        status: 409,
        code: "migration_not_bound",
        message: "This task has no workflow snapshot yet. Starting it uses the latest template.",
      });
    }

    // Also verify non-hard 409 (migration_no_changes / skippedItems) carries English englishMessage
    // so both migrateTaskTemplate and batch migration reasonFromError stay English.
    const upToDateRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "已最新任务", templateId: tpl.id });
    const upToDateId = ((await upToDateRes.json()) as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${upToDateId}/start`, {})).status).toBe(200);
    // Simulate a task closed between plan and execute to verify migrateTaskTemplate throws English 409.
    const closedTaskRes = await human(desk, auth, "POST", "/api/tasks", { projectId, title: "已关闭任务", templateId: tpl.id });
    const closedTaskId = ((await closedTaskRes.json()) as { task: { id: string } }).task.id;
    desk.store.tasks.updateTask(closedTaskId, { status: "closed", workflow_state: "closed", closed_at: now, updated_at: now });
    let closedErr: unknown;
    try {
      migrateTaskTemplate(desk.store, closedTaskId, "wp1_dummy", { kind: "agent", name: "admin" });
    } catch (error) {
      closedErr = error;
    }
    expect(closedErr).toBeInstanceOf(HttpError);
    expect((closedErr as HttpError).status).toBe(409);
    expect((closedErr as HttpError).message).toMatch(CJK);
    expect((closedErr as HttpError).englishMessage).toBe("This task is closed and cannot migrate workflow templates.");

    // Verify batch migration reasonFromError yields monolingual English when migrateTaskTemplate throws 409 mid-batch.
    await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      version: 1,
      stages: [{ id: tpl.stages[0]!.id, name: "人工确认四版", kind: "human_only", position: 0, promptTemplate: "四版提示", autoAdvance: false }],
    });
    const origTransaction = desk.store.transaction.bind(desk.store);
    let closedBeforeExec = false;
    desk.store.transaction = ((fn: () => unknown) => {
      if (!closedBeforeExec) {
        closedBeforeExec = true;
        desk.store.tasks.updateTask(upToDateId, { status: "closed", workflow_state: "closed", closed_at: now, updated_at: now });
      }
      return origTransaction(fn);
    }) as typeof desk.store.transaction;
    let batchReport;
    try {
      batchReport = migrateTemplateTasks(desk.store, tpl.id, { kind: "agent", name: "admin" }, "en", { includeTranslations: false });
    } finally {
      desk.store.transaction = origTransaction;
    }
    const batchEntry = batchReport.results.find((item) => item.taskId === upToDateId)!;
    expect(batchEntry.outcome).toBe("skipped");
    expect(batchEntry.reasons).toEqual([
      { code: "migration_task_closed", message: "This task is closed and cannot migrate workflow templates." },
    ]);
    expect(batchEntry.reasons[0]).not.toHaveProperty("messageByLanguage");
    for (const r of [...batchEntry.reasons, ...batchEntry.skippedItems]) {
      expect(r).not.toHaveProperty("messageByLanguage");
      expect(r.message).not.toMatch(CJK);
    }

    // update_template with migrateTasks: true returns English migration report without messageByLanguage.
    const updated = await callMcpJson(desk, admin, "update_template", {
      templateId: tpl.id,
      version: 2,
      stages: [{ id: tpl.stages[0]!.id, name: "人工确认三版", kind: "human_only", position: 0, promptTemplate: "三版提示", autoAdvance: false }],
      migrateTasks: true,
    }, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }) as {
      migration: { results: Array<{ taskId: string; title: string; reasons: Array<Record<string, unknown>>; skippedItems: Array<Record<string, unknown>> }> };
    };
    const migratedEntry = updated.migration.results.find((item) => item.taskId === boundTaskId)!;
    expect(migratedEntry.title).toBe("中文待迁移任务");
    for (const reason of [...migratedEntry.reasons, ...migratedEntry.skippedItems]) {
      expect(reason).not.toHaveProperty("messageByLanguage");
      expect(String(reason.message)).not.toMatch(CJK);
    }

    // Setup history failure message in English.
    const historyErr = await desk.bridge.readSetupHistory("con_missing_for_test");
    expect(historyErr.status).toBe("unreachable");
    expect(historyErr.error).not.toMatch(CJK);

    // dispatch_task split startError in English when a child fails to start.
    const dispatchTpl = await (await human(desk, auth, "POST", "/api/templates", {
      name: "分发模板",
      catalogConnectionId: liveId,
      stages: [{ name: "分发", kind: "agent", position: 0, allowAgentDispatch: true, modelCandidates: [{ provider: "omp/test" }] }],
    })).json() as { template: { id: string } };
    const dispatchTask = await (await human(desk, auth, "POST", "/api/tasks", {
      projectId, title: "待拆分任务", templateId: dispatchTpl.template.id,
    })).json() as { task: { id: string } };
    const dispatchTaskId = dispatchTask.task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${dispatchTaskId}/start`, {})).status).toBe(200);
    const parent = desk.store.tasks.getTask(dispatchTaskId)!;
    const origStart = desk.engine.startWorkflow.bind(desk.engine);
    let failFirst = true;
    desk.engine.startWorkflow = async (id, actor, options) => {
      if (failFirst && id !== dispatchTaskId) {
        failFirst = false;
        const err = new HttpError(409, "conflict", "中文内部报错", "中文提示", "English start error");
        err.errorKey = "project.concurrency_conflict";
        err.englishMessage = "English start error";
        err.hintKey = "host.connect_failed_detail";
        throw err;
      }
      return origStart(id, actor, options);
    };
    const splitRes = await callMcpJson(desk, admin, "dispatch_task", {
      taskId: parent.id,
      expectedRunId: parent.current_run_id,
      action: "split",
      reason: "Split into two child tasks",
      tasks: [
        { title: "子任务一", stages: [{ name: "做完", kind: "agent", connectionId: liveId, cwd: "/work/a", modelCandidates: [{ provider: "omp/test" }] }], autoStart: true },
        { title: "子任务二", stages: [{ name: "做完", kind: "agent", connectionId: liveId, cwd: "/work/b", modelCandidates: [{ provider: "omp/test" }] }], autoStart: false },
      ],
    }, { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }) as { tasks: Array<{ started: boolean; startError?: string }> };
    desk.engine.startWorkflow = origStart;
    expect(splitRes.tasks).toHaveLength(2);
    expect(splitRes.tasks[0]?.started).toBe(false);
    expect(splitRes.tasks[0]?.startError).toContain("English start error");
    expect(splitRes.tasks[0]?.startError).not.toMatch(CJK);
  });
});

function assertNoCjkDescriptions(value: unknown, path: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCjkDescriptions(item, `${path}[${index}]`));
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.description === "string") {
    expect(record.description, `${path}.description`).not.toMatch(CJK);
  }
  for (const [key, item] of Object.entries(record)) {
    assertNoCjkDescriptions(item, `${path}.${key}`);
  }
}

function assertFlatSchema(value: unknown, path: string): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertFlatSchema(item, `${path}[${index}]`));
    return;
  }
  const record = value as Record<string, unknown>;
  for (const forbidden of ["oneOf", "anyOf", "allOf", "not"]) {
    expect(record[forbidden], `${path}.${forbidden}`).toBeUndefined();
  }
  for (const [key, item] of Object.entries(record)) {
    assertFlatSchema(item, `${path}.${key}`);
  }
}

async function listMcpTools(desk: OpenedFolio, token: string, extraHeaders: Record<string, string> = {}): Promise<ListedTool[]> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { tools?: ListedTool[] } };
  return body.result?.tools ?? [];
}

async function callMcpJson(
  desk: OpenedFolio,
  token: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<unknown> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError, body.result?.content?.[0]?.text).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}");
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function issueAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "管理测试令牌" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function stageToken(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  connectionId: string,
  title: string,
  later: boolean,
  flags: StageFlags,
): Promise<string> {
  const template = await human(desk, auth, "POST", "/api/templates", {
    name: title,
    catalogConnectionId: connectionId,
    stages: later
      ? [{ name: "前序", position: 0, kind: "human_only", autoAdvance: true, promptTemplate: "确认" }, agentStage("实现", 1, flags)]
      : [agentStage("实现", 0, flags)],
  });
  expect(template.status, title).toBe(201);
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  const created = await human(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(created.status, title).toBe(201);
  const taskId = ((await created.json()) as { task: { id: string } }).task.id;
  const started = await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status, `${title} start`).toBe(200);
  const task = desk.store.tasks.getTask(taskId)!;
  if (later) {
    const current = desk.store.workflow.getTaskStage(task.current_stage_id!)!;
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/stages/${current.id}/approve`, {
      summary: "前序完成",
      expectedRunId: task.current_run_id,
    })).status).toBe(200);
  }
  const latest = desk.store.tasks.getTask(taskId)!;
  return bindRunToken(desk.store, latest.current_run_id!);
}

function agentStage(name: string, position: number, flags: StageFlags) {
  return {
    name,
    position,
    kind: "agent",
    autoAdvance: true,
    promptTemplate: "做完",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...flags,
  };
}
