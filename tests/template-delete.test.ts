import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteTemplate } from "../server/api/agent/admin.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, cleanup, login, upsertResourcePool } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
const info = vi.spyOn(console, "info").mockImplementation(() => {});

afterEach(async () => {
  info.mockClear();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow template deletion", () => {
  it("clears external references, keeps task snapshots, and audits a human delete", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const templateId = await makeTemplate(desk, auth, "将被删除");
    const otherId = await makeTemplate(desk, auth, "另一模板");
    const replacementId = await makeTemplate(desk, auth, "替代模板");
    const projectId = await makeProject(desk, auth, "默认项目", templateId);
    const otherProjectId = await makeProject(desk, auth, "别的项目", otherId);
    const rules = [
      { match: { titleContains: "命中" }, action: "create_or_update", projectId, templateId, autoStart: false },
      { match: { titleContains: "再命中" }, action: "create_or_update", projectId, templateId, autoStart: true },
      { match: { titleContains: "别的" }, action: "ignore", templateId: otherId },
      { match: { titleContains: "无模板" }, action: "comment_only" },
    ];
    const sourceId = await makeSource(desk, auth, {
      name: "路由源",
      defaultProjectId: projectId,
      defaultTemplateId: templateId,
      routingRules: rules,
    });
    const rulesOnlyId = await makeSource(desk, auth, {
      name: "仅规则",
      defaultProjectId: projectId,
      routingRules: [{ match: { titleContains: "仅规则" }, action: "create_or_update", projectId, templateId }],
    });
    const cleanId = await makeSource(desk, auth, {
      name: "无关源",
      defaultProjectId: otherProjectId,
      defaultTemplateId: otherId,
      routingRules: [{ action: "ignore", templateId: otherId }],
    });
    const corruptId = await makeSource(desk, auth, { name: "损坏源", defaultProjectId: projectId, routingRules: [] });
    const nonArrayId = await makeSource(desk, auth, { name: "非数组规则源", defaultProjectId: projectId, routingRules: [] });
    const writeRules = desk.store.db.prepare("UPDATE event_sources SET routing_rules_json = ? WHERE id = ?");
    const nonArrayJson = JSON.stringify({ templateId });
    writeRules.run("{", corruptId);
    writeRules.run(nonArrayJson, nonArrayId);
    const cleanJson = rulesOf(desk, cleanId);
    const now = "2000-01-01T00:00:00.000Z";
    desk.store.db.prepare(
      "INSERT INTO workflow_stages(id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, allow_agent_edit_task, archived_at, created_at, updated_at) VALUES (?, ?, 9, '已归档', 'human_only', '', '[]', 0, 1, 0, ?, ?, ?)",
    ).run("stg_tomb", templateId, now, now, now);
    for (const id of [projectId, otherProjectId]) {
      desk.store.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, id);
    }
    for (const id of [sourceId, rulesOnlyId, cleanId, corruptId, nonArrayId]) {
      desk.store.db.prepare("UPDATE event_sources SET updated_at = ? WHERE id = ?").run(now, id);
    }

    const unboundId = await makeTask(desk, auth, projectId, "未启动预选", templateId);
    const runningId = await makeTask(desk, auth, projectId, "进行中", templateId);
    expect((await human(desk, auth, "POST", `/api/tasks/${runningId}/start`, {})).status).toBe(200);
    const upstreamId = await makeTask(desk, auth, projectId, "上游", null);
    const waitingId = await makeTask(desk, auth, projectId, "等待依赖", templateId);
    expect((await human(desk, auth, "POST", `/api/tasks/${upstreamId}/links`, { targetTaskId: waitingId, relation: "blocks", unlockStageId: null })).status).toBe(201);
    expect((await human(desk, auth, "POST", `/api/tasks/${waitingId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(waitingId)?.workflow_state).toBe("waiting_dependencies");
    const doneId = await makeTask(desk, auth, projectId, "已完成", null);
    bindTaskSnapshot(desk.store, doneId, templateId);
    desk.store.tasks.updateTask(doneId, { status: "done", completed_at: now, updated_at: now });
    const closedId = await makeTask(desk, auth, projectId, "已关闭", null);
    bindTaskSnapshot(desk.store, closedId, templateId);
    desk.store.tasks.updateTask(closedId, { status: "closed", workflow_state: "closed", closed_at: now, closed_by: "测试负责人", close_reason: "结束", updated_at: now });
    const boundIds = [runningId, waitingId, doneId, closedId];
    const beforeStages = Object.fromEntries(boundIds.map((id) => [id, desk.store.workflow.listTaskStages(id)]));

    const preview = await human(desk, auth, "GET", `/api/templates/${templateId}/references`);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as PreviewBody;
    expect(previewBody.template).toEqual({ id: templateId, name: "将被删除" });
    expect(previewBody.references.projectDefaults).toEqual([{ id: projectId, name: "默认项目" }]);
    expect(previewBody.references.eventSourceDefaults).toEqual([{ id: sourceId, name: "路由源" }]);
    expect(byName(previewBody.references.eventSourceRoutingRules)).toEqual(byName([
      { id: rulesOnlyId, name: "仅规则", matchedRulesCount: 1 },
      { id: sourceId, name: "路由源", matchedRulesCount: 2 },
    ]));
    expect(previewBody.references.unboundPreferenceTaskCount).toBe(1);
    expect(previewBody.references.boundTaskCount).toBe(4);

    info.mockClear();
    const deleted = await human(desk, auth, "DELETE", `/api/templates/${templateId}`);
    expect(deleted.status).toBe(200);
    const body = await deleted.json() as DeleteBody;
    expect(Object.keys(body).sort()).toEqual(["affected", "auditId", "deleted", "ok"]);
    expect(body.ok).toBe(true);
    expect(body.deleted).toEqual({ id: templateId, name: "将被删除" });
    expect(body.auditId).toMatch(/^aud_/);
    expect(body.affected.clearedProjects).toEqual(previewBody.references.projectDefaults);
    expect(body.affected.clearedEventSourceDefaults).toEqual(previewBody.references.eventSourceDefaults);
    expect(byName(body.affected.clearedEventSourceRoutingRules)).toEqual(byName([
      { id: rulesOnlyId, name: "仅规则", clearedRulesCount: 1 },
      { id: sourceId, name: "路由源", clearedRulesCount: 2 },
    ]));
    expect(body.affected.unboundPreferenceTaskCount).toBe(1);
    expect(body.affected.boundTaskCount).toBe(4);
    expect(Object.keys(body.affected).sort()).toEqual(Object.keys(emptyAffected).sort());

    expect(desk.store.templates.getWorkflowTemplate(templateId)).toBeNull();
    expect(desk.store.db.prepare("SELECT COUNT(*) AS n FROM workflow_stages WHERE template_id = ?").get(templateId)).toEqual({ n: 0 });
    expect(desk.store.tasks.getProject(projectId)?.default_template_id).toBeNull();
    expect(desk.store.tasks.getProject(otherProjectId)?.default_template_id).toBe(otherId);
    expect(desk.store.events.getEventSource(sourceId)?.default_template_id).toBeNull();
    expect(JSON.parse(rulesOf(desk, sourceId))).toEqual([
      { match: { titleContains: "命中" }, action: "create_or_update", projectId, autoStart: false },
      { match: { titleContains: "再命中" }, action: "create_or_update", projectId, autoStart: true },
      { match: { titleContains: "别的" }, action: "ignore", templateId: otherId },
      { match: { titleContains: "无模板" }, action: "comment_only" },
    ]);
    expect(JSON.parse(rulesOf(desk, rulesOnlyId))).toEqual([
      { match: { titleContains: "仅规则" }, action: "create_or_update", projectId },
    ]);
    expect(rulesOf(desk, cleanId)).toBe(cleanJson);
    expect(rulesOf(desk, corruptId)).toBe("{");
    expect(rulesOf(desk, nonArrayId)).toBe(nonArrayJson);
    expect(desk.store.tasks.getProject(projectId)?.updated_at).not.toBe(now);
    expect(desk.store.tasks.getProject(otherProjectId)?.updated_at).toBe(now);
    expect(desk.store.events.getEventSource(sourceId)?.updated_at).not.toBe(now);
    expect(desk.store.events.getEventSource(rulesOnlyId)?.updated_at).not.toBe(now);
    expect(desk.store.events.getEventSource(cleanId)?.updated_at).toBe(now);
    expect(desk.store.events.getEventSource(corruptId)?.updated_at).toBe(now);
    expect(desk.store.events.getEventSource(nonArrayId)?.updated_at).toBe(now);
    for (const id of boundIds) {
      expect(desk.store.workflow.listTaskStages(id)).toEqual(beforeStages[id]);
      expect(desk.store.tasks.getTask(id)?.template_id).toBe(templateId);
    }
    expect(desk.store.tasks.getTask(unboundId)?.template_id).toBe(templateId);
    expect((await human(desk, auth, "GET", "/api/templates")).status).toBe(200);
    const listed = await (await human(desk, auth, "GET", "/api/templates")).json() as { templates: Array<{ id: string }> };
    expect(listed.templates.map((item) => item.id)).not.toContain(templateId);

    const ingested = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceId,
      externalKey: "hit-1",
      eventType: "note",
      title: "命中这条",
    });
    expect(ingested.status).toBe(200);
    expect(await ingested.json()).toMatchObject({ status: "processed" });
    const saved = await human(desk, auth, "PATCH", `/api/event-sources/${sourceId}`, {
      routingRules: JSON.parse(rulesOf(desk, sourceId)),
    });
    expect(saved.status).toBe(200);
    const blockedStart = await human(desk, auth, "POST", `/api/tasks/${unboundId}/start`, {});
    expect(blockedStart.status).toBe(400);
    expect(await blockedStart.json()).toMatchObject({ error: { code: "bad_template" } });
    expect(desk.store.tasks.getTask(unboundId)?.template_id).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(unboundId)).toEqual([]);
    expect((await human(desk, auth, "POST", `/api/tasks/${unboundId}/start`, { templateId: replacementId })).status).toBe(200);

    const running = desk.store.tasks.getTask(runningId)!;
    const approved = await human(desk, auth, "POST", `/api/tasks/${runningId}/stages/${running.current_stage_id}/approve`, {
      summary: "模板已删，快照仍可验收",
      expectedRunId: running.current_run_id,
    });
    expect(approved.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(runningId)[0]?.status).toBe("delivered");
    expect((await human(desk, auth, "PATCH", `/api/tasks/${upstreamId}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await human(desk, auth, "POST", `/api/tasks/${upstreamId}/accept`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(waitingId)?.workflow_state).toBe("waiting_human");
    expect(desk.store.tasks.getTask(waitingId)?.current_stage_id).toBe(beforeStages[waitingId]?.[0]?.id);

    const rows = auditRows(desk.store).filter((row) => row.action === "workflow_template.deleted");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: body.auditId,
      action: "workflow_template.deleted",
      subject_id: templateId,
      subject_name: "将被删除",
      actor_type: "human",
      actor_name: "User",
      actor_token_id: null,
      entry: "human_rest",
    });
    expect(rows[0]?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const affectedJson = rows[0]?.affected_json;
    expect(typeof affectedJson).toBe("string");
    expect(JSON.parse(String(affectedJson))).toEqual(body.affected);
    const logs = deletionLogs();
    expect(logs).toEqual([{
      event: "workflow_template_deleted",
      auditId: body.auditId,
      action: "workflow_template.deleted",
      templateId,
      templateName: "将被删除",
      actorType: "human",
      actorName: "User",
      actorTokenId: null,
      entry: "human_rest",
      affected: body.affected,
      createdAt: rows[0]?.created_at,
    }]);
  });

  it("audits an admin delete without storing the bearer secret", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const issued = await human(desk, auth, "POST", "/api/tokens", { name: "删除员" });
    expect(issued.status).toBe(201);
    const token = await issued.json() as { secret: string; token: { id: string; name: string } };
    const templateId = await makeTemplate(desk, auth, "管理端删除");
    info.mockClear();
    const deleted = await agent(desk, token.secret, "DELETE", `/api/agent/v1/templates/${templateId}`);
    expect(deleted.status).toBe(200);
    const body = await deleted.json() as DeleteBody;
    expect(body).toEqual({
      ok: true, deleted: { id: templateId, name: "管理端删除" }, affected: emptyAffected, auditId: expect.stringMatching(/^aud_/),
    });
    const row = auditRows(desk.store).find((item) => item.action === "workflow_template.deleted");
    expect(row).toMatchObject({
      id: body.auditId,
      actor_type: "agent",
      actor_name: "删除员",
      actor_token_id: token.token.id,
      entry: "admin_rest",
    });
    expect(JSON.stringify(row)).not.toContain(token.secret);
    const logs = deletionLogs();
    expect(logs).toEqual([expect.objectContaining({
      auditId: body.auditId, templateId, actorType: "agent", actorTokenId: token.token.id, entry: "admin_rest",
      createdAt: row?.created_at,
    })]);
    expect(JSON.stringify(logs)).not.toContain(token.secret);
  });

  it("audits MCP deletes for either template id alias and rejects invalid or repeated deletes", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const issued = await human(desk, auth, "POST", "/api/tokens", { name: "MCP 删除" });
    expect(issued.status).toBe(201);
    const { secret: token, token: actorToken } = await issued.json() as { secret: string; token: { id: string } };
    const byId = await makeTemplate(desk, auth, "按 id");
    const byAlias = await makeTemplate(desk, auth, "按别名");
    info.mockClear();
    for (const { args, id, name } of [
      { args: { id: `  ${byId}  ` }, id: byId, name: "按 id" },
      { args: { templateId: byAlias }, id: byAlias, name: "按别名" },
    ]) {
      const result = await rpc(desk, token, "delete_template", args);
      expect(result.status).toBe(200);
      expect(result.body.result?.isError).not.toBe(true);
      const body = toolPayload(result);
      expect(body).toEqual({ ok: true, deleted: { id, name }, affected: emptyAffected, auditId: expect.stringMatching(/^aud_/) });
      const row = auditRows(desk.store).find((item) => item.id === body.auditId);
      expect(row).toMatchObject({ action: "workflow_template.deleted", subject_id: id, actor_type: "agent", actor_token_id: actorToken.id, entry: "mcp" });
      expect(deletionLogs().at(-1)).toMatchObject({
        auditId: body.auditId, templateId: id, actorType: "agent", actorTokenId: actorToken.id, entry: "mcp", createdAt: row?.created_at,
      });
    }
    const again = await rpc(desk, token, "delete_template", { id: byId });
    expect(toolPayload(again)).toMatchObject({ status: 404, code: "not_found" });
    const conflict = await rpc(desk, token, "delete_template", { id: byId, templateId: byAlias });
    expect(toolPayload(conflict)).toMatchObject({ status: 400, code: "bad_field" });
    const blank = await rpc(desk, token, "delete_template", { id: "  ", templateId: "" });
    expect(toolPayload(blank)).toMatchObject({ status: 400, code: "bad_field" });
    const typed = await rpc(desk, token, "delete_template", { id: 12 });
    expect(toolPayload(typed)).toMatchObject({ status: 400, code: "bad_field" });
    const missing = await agent(desk, token, "DELETE", "/api/agent/v1/templates/tpl_missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found", message: "Workflow template not found." } });
    expect(auditRows(desk.store).filter((row) => row.action === "workflow_template.deleted")).toHaveLength(2);
    expect(deletionLogs()).toHaveLength(2);
    const listed = toolPayload(await rpc(desk, token, "list_templates", {})) as { templates: Array<{ id: string }> };
    expect(listed.templates.map((item) => item.id)).not.toContain(byId);
  });

  it.each(["human_rest", "admin_rest", "mcp"] as const)("logs the %s delete only after commit", async (entry) => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const issued = await human(desk, auth, "POST", "/api/tokens", { name: "删除员" });
    expect(issued.status).toBe(201);
    const { secret, token } = await issued.json() as { secret: string; token: { id: string } };
    const id = await makeTemplate(desk, auth, "提交后日志");
    const observedLogs: Array<{ inTransaction: boolean; payload: unknown }> = [];
    info.mockImplementation((message) => {
      if (typeof message === "string" && message.includes("workflow_template_deleted")) {
        observedLogs.push({ inTransaction: desk.store.db.inTransaction, payload: JSON.parse(message) as unknown });
      }
    });
    try {
      const result = entry === "mcp"
        ? await rpc(desk, secret, "delete_template", { id })
        : entry === "human_rest"
          ? await human(desk, auth, "DELETE", `/api/templates/${id}`)
          : await agent(desk, secret, "DELETE", `/api/agent/v1/templates/${id}`);
      expect(result.status).toBe(200);
      const body = result instanceof Response ? await result.json() as DeleteBody : toolPayload(result);
      expect(Object.keys(body).sort()).toEqual(["affected", "auditId", "deleted", "ok"]);
      expect(body.ok).toBe(true);
      expect("createdAt" in body).toBe(false);
      const rows = templateDeleteAudits(desk.store, id);
      expect(rows).toHaveLength(1);
      expect(observedLogs).toEqual([{
        inTransaction: false,
        payload: expect.objectContaining({
          auditId: body.auditId,
          templateId: id,
          createdAt: rows[0]?.created_at,
          entry,
          actorType: entry === "human_rest" ? "human" : "agent",
          actorTokenId: entry === "human_rest" ? null : token.id,
        }),
      }]);
    } finally {
      info.mockImplementation(() => {});
    }
  });

  it.each(["Human", "Agent REST"] as const)("rolls back the %s delete and its audit without logging", async (entry) => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const issued = await human(desk, auth, "POST", "/api/tokens", { name: "回滚探针" });
    expect(issued.status).toBe(201);
    const { secret } = await issued.json() as { secret: string };
    const id = await makeTemplate(desk, auth, "回滚模板");
    const store = desk.store;
    const probes: Array<{ inTransaction: boolean; templateStillExists: boolean; auditRows: unknown[]; logCount: number }> = [];
    const runRealTx = store.transaction.bind(store);
    const txSpy = vi.spyOn(store, "transaction").mockImplementationOnce((fn) => runRealTx(() => {
      fn();
      // Hono turns any thrown assertion into a 500; assert only after the request returns.
      probes.push({
        inTransaction: store.db.inTransaction,
        templateStillExists: store.templates.getWorkflowTemplate(id) !== null,
        auditRows: templateDeleteAudits(store, id),
        logCount: deletionLogs().length,
      });
      throw new Error("forced_outer_rollback");
    }));
    try {
      const response = entry === "Human"
        ? await human(desk, auth, "DELETE", `/api/templates/${id}`)
        : await agent(desk, secret, "DELETE", `/api/agent/v1/templates/${id}`);
      expect(response.status).toBe(500);
      expect(txSpy).toHaveBeenCalledOnce();
      expect(probes).toEqual([{
        inTransaction: true,
        templateStillExists: false,
        auditRows: [expect.objectContaining({ action: "workflow_template.deleted", subject_id: id })],
        logCount: 0,
      }]);
      expect(store.db.inTransaction).toBe(false);
      expect(store.templates.getWorkflowTemplate(id)?.name).toBe("回滚模板");
      expect(templateDeleteAudits(store, id)).toEqual([]);
      expect(deletionLogs()).toEqual([]);
    } finally {
      txSpy.mockRestore();
    }
  });

  it("keeps the audit timestamp internal and bare store deletion silent", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const internalId = await makeTemplate(desk, auth, "仓内记录");
    const publicId = await makeTemplate(desk, auth, "公开结果");
    const audit = { actorType: "agent", actorName: "删除员", actorTokenId: "tok_test", entry: "admin_rest" } as const;

    const record = desk.store.templates.deleteWorkflowTemplate(internalId, audit);
    const rows = templateDeleteAudits(desk.store, internalId);
    expect(rows).toHaveLength(1);
    expect(record).toEqual({
      deleted: { id: internalId, name: "仓内记录" }, affected: emptyAffected, auditId: rows[0]?.id, createdAt: rows[0]?.created_at,
    });
    expect(deletionLogs()).toEqual([]);

    const result = deleteTemplate(desk.store, publicId, audit);
    expect(Object.keys(result).sort()).toEqual(["affected", "auditId", "deleted"]);
    expect("createdAt" in result).toBe(false);
  });

  it("hides delete from a stage token and rejects human deletes without CSRF, without writing", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const projectId = await makeProject(desk, auth, "阶段边界", null);
    const templateId = await makeTemplate(desk, auth, "不能删");
    const taskId = await makeTask(desk, auth, projectId, "自己的任务", templateId);
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
    info.mockClear();
    const withoutCsrf = await desk.app.request(`http://localhost/api/templates/${templateId}`, {
      method: "DELETE",
      headers: { cookie: auth.cookie, origin: "http://localhost" },
    });
    expect(withoutCsrf.status).toBe(403);
    expect(await withoutCsrf.json()).toMatchObject({ error: { code: "csrf" } });
    const listed = await rpc(desk, runToken, "tools/list", {});
    const names = (listed.body.result?.tools ?? []).map((tool) => tool.name);
    expect(names).not.toContain("delete_template");
    const called = await rpc(desk, runToken, "delete_template", { id: templateId });
    expect(toolPayload(called)).toMatchObject({ status: 403, code: "forbidden" });
    const readTemplate = await agent(desk, runToken, "GET", `/api/agent/v1/templates/${templateId}`);
    const removeTemplate = await agent(desk, runToken, "DELETE", `/api/agent/v1/templates/${templateId}`);
    const readReferences = await agent(desk, runToken, "GET", `/api/agent/v1/templates/${templateId}/references`);
    expect(readTemplate.status).toBe(403);
    expect(removeTemplate.status).toBe(403);
    expect(readReferences.status).toBe(403);
    expect(await readTemplate.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(await removeTemplate.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(await readReferences.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(desk.store.templates.getWorkflowTemplate(templateId)?.name).toBe("不能删");
    expect(auditRows(desk.store).filter((row) => row.action === "workflow_template.deleted")).toEqual([]);
    expect(deletionLogs()).toEqual([]);
  });

  it("rejects workflow-scoped resource pool targets on all delete surfaces without audit or cleanup", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const templateId = await makeTemplate(desk, auth, "资源池模板");
    const projectId = await makeProject(desk, auth, "保留默认模板", templateId);
    upsertResourcePool(desk.store, { name: "模板池", scope: "workflow", targetId: templateId, capacity: 1 });
    const issued = await human(desk, auth, "POST", "/api/tokens", { name: "资源池删除员" });
    expect(issued.status).toBe(201);
    const { secret } = await issued.json() as { secret: string };
    info.mockClear();

    const assertUnchanged = () => {
      expect(desk.store.templates.getWorkflowTemplate(templateId)?.name).toBe("资源池模板");
      expect(desk.store.tasks.getProject(projectId)?.default_template_id).toBe(templateId);
      expect(auditRows(desk.store).filter((row) => row.action === "workflow_template.deleted")).toEqual([]);
      expect(deletionLogs()).toEqual([]);
    };
    for (const remove of [
      () => human(desk, auth, "DELETE", `/api/templates/${templateId}`),
      () => agent(desk, secret, "DELETE", `/api/agent/v1/templates/${templateId}`),
    ]) {
      const response = await remove();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "resource_pool_in_use" } });
      assertUnchanged();
    }
    const mcp = await rpc(desk, secret, "delete_template", { id: templateId });
    expect(mcp.body.result?.isError).toBe(true);
    expect(toolPayload(mcp)).toMatchObject({ status: 409, code: "resource_pool_in_use" });
    assertUnchanged();
  });

  it("returns not found when another connection deletes the template first", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const templateId = await makeTemplate(desk, auth, "竞态");
    const script = path.join(desk.root, "race-worker.mjs");
    // The parent delete blocks inside better-sqlite3, so this worker has to release the write lock on its own clock.
    writeFileSync(script, `
      import { createRequire } from "node:module";
      import { parentPort, workerData } from "node:worker_threads";
      const Database = createRequire(workerData.requireFrom)("better-sqlite3");
      const db = new Database(workerData.file);
      db.pragma("busy_timeout = 5000");
      db.pragma("foreign_keys = ON");
      db.exec("BEGIN IMMEDIATE");
      parentPort.postMessage("locked");
      setTimeout(() => {
        db.prepare("DELETE FROM workflow_templates WHERE id = ?").run(workerData.id);
        db.exec("COMMIT");
        db.close();
        parentPort.postMessage("done");
      }, 200);
    `);
    const worker = new Worker(script, {
      workerData: {
        file: path.join(desk.root, "desk", "desk.sqlite"),
        id: templateId,
        requireFrom: path.join(process.cwd(), "package.json"),
      },
    });
    try {
      const locked = Promise.withResolvers<void>();
      worker.once("message", () => locked.resolve());
      worker.once("error", locked.reject);
      await locked.promise;
      info.mockClear();
      const response = await human(desk, auth, "DELETE", `/api/templates/${templateId}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
      expect(auditRows(desk.store).filter((row) => row.action === "workflow_template.deleted")).toEqual([]);
      expect(deletionLogs()).toEqual([]);
    } finally {
      await worker.terminate();
    }
  });

  it("recreates the audit table on an existing database without dropping user rows", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-audit-migrate-"));
    const file = path.join(root, "desk.sqlite");
    const store = new FolioStore(file);
    const now = "2026-12-05T00:00:00.000Z";
    store.tasks.insertProject({ id: "prj_old", name: "旧项目", summary: "", created_at: now, updated_at: now });
    store.close();
    const stale = new FolioStore(file);
    stale.db.exec("DROP TABLE admin_audit_logs");
    stale.close();
    const again = new FolioStore(file);
    expect(again.tasks.getProject("prj_old")?.name).toBe("旧项目");
    expect(again.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_audit_logs'").get()).toEqual({ name: "admin_audit_logs" });
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("translates a missing human delete and serves the agent wording in English", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const token = ((await (await human(desk, auth, "POST", "/api/tokens", { name: "中文" })).json()) as { secret: string }).secret;
    const humanMissing = await desk.app.request("http://localhost/api/templates/tpl_missing", authed(auth, {
      method: "DELETE",
      headers: { "x-folio-language": "en" },
    }));
    expect(humanMissing.status).toBe(404);
    expect(await humanMissing.json()).toMatchObject({ error: { code: "not_found", message: "Workflow template not found." } });
    const agentMissing = await desk.app.request("http://localhost/api/agent/v1/templates/tpl_missing", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "x-folio-language": "en" },
    });
    expect(agentMissing.status).toBe(404);
    expect(await agentMissing.json()).toMatchObject({ error: { code: "not_found", message: "Workflow template not found." } });
    expect(auditRows(desk.store)).toEqual([]);
    expect(deletionLogs()).toEqual([]);
  });
});

type PreviewBody = {
  template: { id: string; name: string };
  references: {
    projectDefaults: Array<{ id: string; name: string }>;
    eventSourceDefaults: Array<{ id: string; name: string }>;
    eventSourceRoutingRules: Array<{ id: string; name: string; matchedRulesCount: number }>;
    unboundPreferenceTaskCount: number;
    boundTaskCount: number;
  };
};

type DeleteBody = {
  ok: boolean;
  deleted: { id: string; name: string };
  affected: {
    clearedProjects: Array<{ id: string; name: string }>;
    clearedEventSourceDefaults: Array<{ id: string; name: string }>;
    clearedEventSourceRoutingRules: Array<{ id: string; name: string; clearedRulesCount: number }>;
    unboundPreferenceTaskCount: number;
    boundTaskCount: number;
  };
  auditId: string;
};

const emptyAffected: DeleteBody["affected"] = {
  clearedProjects: [], clearedEventSourceDefaults: [], clearedEventSourceRoutingRules: [],
  unboundPreferenceTaskCount: 0, boundTaskCount: 0,
};

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  }));
}

async function rpc(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const method = name === "tools/list" ? "tools/list" : "tools/call";
  const params = name === "tools/list" ? {} : { name, arguments: args };
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }>; isError?: boolean } } };
}

function toolPayload(result: { body: { result?: { content?: Array<{ text?: string }>; isError?: boolean } } }): Record<string, unknown> {
  return JSON.parse(result.body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/templates", {
    name,
    stages: [{ name: "人工", kind: "human_only", position: 0, autoAdvance: true }],
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, templateId: string | null): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/projects", {
    name,
    ...(templateId ? { defaultTemplateId: templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function makeSource(desk: OpenedFolio, auth: { cookie: string; csrf: string }, body: Record<string, unknown>): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/event-sources", { sourceType: "generic", ...body });
  expect(response.status).toBe(201);
  return ((await response.json()) as { source: { id: string } }).source.id;
}

function rulesOf(desk: OpenedFolio, id: string): string {
  return (desk.store.db.prepare("SELECT routing_rules_json FROM event_sources WHERE id = ?").get(id) as { routing_rules_json: string }).routing_rules_json;
}

function auditRows(store: FolioStore): Array<Record<string, unknown>> {
  return store.db.prepare("SELECT * FROM admin_audit_logs ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
}

function templateDeleteAudits(store: FolioStore, id: string) {
  return auditRows(store).filter((row) => row.action === "workflow_template.deleted" && row.subject_id === id);
}

function deletionLogs(): unknown[] {
  return info.mock.calls
    .map((call) => String(call[0] ?? ""))
    .filter((line) => line.includes("workflow_template_deleted"))
    .map((line) => JSON.parse(line) as unknown);
}

function byName<T extends { name: string }>(rows: T[]): T[] {
  return [...rows].sort((left, right) => left.name.localeCompare(right.name));
}
