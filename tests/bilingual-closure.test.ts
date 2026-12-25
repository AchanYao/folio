import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "@shared/dto/common.js";
import { parseTemplateDocument, TemplateDocumentError } from "@shared/template-yaml.js";
import { fieldLabelEn } from "@shared/errors/labels.js";
import { renderError } from "@shared/errors.js";
import { formatHostScheduleFailure, hostScheduleCatalogError } from "../server/paseo/schedule-session.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login } from "./helpers.js";

const CJK = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function createAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const res = await desk.app.request(
    "http://localhost/api/tokens",
    authed(auth, { method: "POST", body: JSON.stringify({ name: "bilingual-test-admin", scope: "admin" }) }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

describe("bilingual closure", () => {
  it("localizes human event dry-run responses when header is explicit and keeps Agent REST pure English", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const adminToken = await createAdminToken(desk, auth);

    const project = ((await (await desk.app.request(
      "http://localhost/api/projects",
      authed(auth, { method: "POST", body: JSON.stringify({ name: "DryRun Project" }) }),
    )).json()) as { project: { id: string } }).project;
    const template = ((await (await desk.app.request(
      "http://localhost/api/templates",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "DryRun Tpl", stages: [{ position: 0, name: "Review", kind: "human_only", promptTemplate: "Check" }] }),
      }),
    )).json()) as { template: { id: string } }).template;
    const source = ((await (await desk.app.request(
      "http://localhost/api/event-sources",
      authed(auth, {
        method: "POST",
        body: JSON.stringify({
          name: "GH",
          sourceType: "generic",
          defaultProjectId: project.id,
          defaultTemplateId: template.id,
          autoStart: true,
          routingRules: [
            { match: { titleContains: "skip" }, action: "ignore" },
            { match: { eventTypes: ["issue"] }, action: "create_or_update", autoStart: true },
          ],
        }),
      }),
    )).json()) as { source: { id: string } }).source;

    const baseBody = { sourceId: source.id, externalKey: "EXT-10", deliveryId: "del-10", eventType: "issue", title: "Bug" };

    // 1. Human no header -> default zh-CN, no *ByLanguage
    const legacy = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", body: JSON.stringify(baseBody) }),
    )).json()) as Record<string, unknown>;
    expect(String(legacy.summaryText)).toContain("会新建任务");
    expect(legacy).not.toHaveProperty("summaryTextByLanguage");
    expect(legacy).not.toHaveProperty("errorByLanguage");

    // 2. Human invalid header -> fallback zh-CN, no *ByLanguage
    const invalid = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "fr" }, body: JSON.stringify(baseBody) }),
    )).json()) as Record<string, unknown>;
    expect(String(invalid.summaryText)).toContain("会新建任务");
    expect(invalid).not.toHaveProperty("summaryTextByLanguage");

    // 3. Human explicit en -> English + summaryTextByLanguage
    const enRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "en" }, body: JSON.stringify(baseBody) }),
    )).json()) as { summaryText: string; summaryTextByLanguage: { "zh-CN": string; en: string }; error: string | null; errorByLanguage?: { "zh-CN": string; en: string } };
    expect(enRes.summaryText).toContain("Would create a task");
    expect(CJK.test(enRes.summaryText)).toBe(false);
    expect(enRes.summaryTextByLanguage["zh-CN"]).toContain("会新建任务");
    expect(enRes.summaryTextByLanguage.en).toBe(enRes.summaryText);
    expect(enRes.error).toBeNull();
    expect(enRes).not.toHaveProperty("errorByLanguage");

    // 4. Human explicit zh-CN -> Chinese + summaryTextByLanguage
    const zhRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "zh-CN" }, body: JSON.stringify(baseBody) }),
    )).json()) as { summaryText: string; summaryTextByLanguage: { "zh-CN": string; en: string } };
    expect(zhRes.summaryText).toContain("会新建任务");
    expect(zhRes.summaryTextByLanguage.en).toContain("Would create a task");

    // 5. Error outcome with missing template -> errorByLanguage populated
    const errRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "en" }, body: JSON.stringify({ ...baseBody, templateId: "tpl_missing" }) }),
    )).json()) as { outcome: string; summaryText: string; error: string; errorByLanguage: { "zh-CN": string; en: string }; summaryTextByLanguage: { "zh-CN": string; en: string } };
    expect(errRes.outcome).toBe("error");
    expect(CJK.test(errRes.error)).toBe(false);
    expect(CJK.test(errRes.summaryText)).toBe(false);
    expect(CJK.test(errRes.errorByLanguage["zh-CN"])).toBe(true);
    expect(errRes.errorByLanguage.en).toBe(errRes.error);
    expect(errRes.summaryTextByLanguage["zh-CN"]).toContain("不会写入");

    // 6. Ignored outcome in English
    const ignRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "en" }, body: JSON.stringify({ ...baseBody, title: "skip me", deliveryId: "del-skip" }) }),
    )).json()) as { outcome: string; summaryText: string };
    expect(ignRes.outcome).toBe("ignored");
    expect(ignRes.summaryText).toContain("Would ignore");
    expect(CJK.test(ignRes.summaryText)).toBe(false);

    // 7. Ingest then deduplicated & appended_comment outcomes in English
    const ingested = (await (await desk.app.request(
      "http://localhost/api/events/ingest",
      authed(auth, { method: "POST", body: JSON.stringify(baseBody) }),
    )).json()) as { task: { id: string } };
    const dupRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "en" }, body: JSON.stringify(baseBody) }),
    )).json()) as { outcome: string; summaryText: string };
    expect(dupRes.outcome).toBe("deduplicated");
    expect(dupRes.summaryText).toContain("Would deduplicate");
    expect(CJK.test(dupRes.summaryText)).toBe(false);

    const appRes = (await (await desk.app.request(
      "http://localhost/api/events/dry-run",
      authed(auth, { method: "POST", headers: { [FOLIO_LANGUAGE_HEADER]: "en" }, body: JSON.stringify({ ...baseBody, deliveryId: "del-11", title: "follow up" }) }),
    )).json()) as { outcome: string; summaryText: string };
    expect(appRes.outcome).toBe("appended_comment");
    expect(appRes.summaryText).toContain("Would append a comment");
    expect(appRes.summaryText).toContain(ingested.task.id);
    expect(CJK.test(appRes.summaryText)).toBe(false);

    // 8. Agent REST ignores zh-CN header & Accept-Language, returns pure English with no *ByLanguage / translations
    const agentRes = (await (await desk.app.request("http://localhost/api/agent/v1/events/dry-run", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        [FOLIO_LANGUAGE_HEADER]: "zh-CN",
        "accept-language": "zh-CN,zh;q=0.9",
      },
      body: JSON.stringify({ ...baseBody, externalKey: "EXT-12", deliveryId: "del-12", templateId: "tpl_missing" }),
    })).json()) as Record<string, unknown>;
    expect(agentRes.outcome).toBe("error");
    expect(CJK.test(String(agentRes.summaryText))).toBe(false);
    expect(CJK.test(String(agentRes.error))).toBe(false);
    expect(agentRes).not.toHaveProperty("summaryTextByLanguage");
    expect(agentRes).not.toHaveProperty("errorByLanguage");
    expect(agentRes).not.toHaveProperty("translations");

    // 9. Stage token (folio_run_) still returns 403 on Agent REST dry-run
    const taskRes = (await (await desk.app.request(
      "http://localhost/api/tasks",
      authed(auth, { method: "POST", body: JSON.stringify({ title: "T", projectId: project.id, templateId: template.id }) }),
    )).json()) as { task: { id: string } };
    await desk.app.request(`http://localhost/api/tasks/${taskRes.task.id}/start`, authed(auth, { method: "POST", body: "{}" }));
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(taskRes.task.id)!.current_run_id!);
    const forbidden = await desk.app.request("http://localhost/api/agent/v1/events/dry-run", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify(baseBody),
    });
    expect(forbidden.status).toBe(403);
  });

  it("localizes human schedule host diagnostics with errorByLanguage and preserves raw external errors", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const adminToken = await createAdminToken(desk, auth);

    const connRes = (await (await desk.app.request(
      "http://localhost/api/connections",
      authed(auth, { method: "POST", body: JSON.stringify({ name: "Offline Box", url: "ws://127.0.0.1:6769/ws" }) }),
    )).json()) as { connection: { id: string } };
    const connId = connRes.connection.id;

    // 1. Human no header -> default zh-CN, no errorByLanguage
    const legacy = (await (await desk.app.request(
      `http://localhost/api/schedules?connectionId=${connId}`,
      authed(auth),
    )).json()) as { hosts: Array<Record<string, unknown>> };
    expect(legacy.hosts[0]?.error).toBe("宿主机当前未连接。");
    expect(legacy.hosts[0]).not.toHaveProperty("errorByLanguage");

    // 2. Human explicit en -> English + errorByLanguage
    const enRes = (await (await desk.app.request(
      `http://localhost/api/schedules?connectionId=${connId}`,
      authed(auth, { headers: { [FOLIO_LANGUAGE_HEADER]: "en" } }),
    )).json()) as { hosts: Array<{ error: string; errorByLanguage: { "zh-CN": string; en: string } }> };
    expect(enRes.hosts[0]?.error).toBe("The host is not connected.");
    expect(enRes.hosts[0]?.errorByLanguage).toEqual({
      "zh-CN": "宿主机当前未连接。",
      en: "The host is not connected.",
    });

    // 3. Human explicit zh-CN -> Chinese + errorByLanguage
    const zhRes = (await (await desk.app.request(
      `http://localhost/api/schedules?connectionId=${connId}`,
      authed(auth, { headers: { [FOLIO_LANGUAGE_HEADER]: "zh-CN" } }),
    )).json()) as { hosts: Array<{ error: string; errorByLanguage: { "zh-CN": string; en: string } }> };
    expect(zhRes.hosts[0]?.error).toBe("宿主机当前未连接。");
    expect(zhRes.hosts[0]?.errorByLanguage?.en).toBe("The host is not connected.");

    // 4. Raw external error, protocol mismatch, timeout, and non-Error fallback formatting
    const rawMsg = "Daemon boom · 原文";
    expect(formatHostScheduleFailure(new Error(rawMsg), "en", true, [])).toEqual({ error: rawMsg });
    expect(formatHostScheduleFailure(new Error(rawMsg), "zh", true, [])).toEqual({ error: rawMsg });
    expect(formatHostScheduleFailure("unexpected", "en", true, [])).toEqual({
      error: "The schedule could not be read.",
      errorByLanguage: { "zh-CN": "定时任务读取失败。", en: "The schedule could not be read." },
    });
    expect(formatHostScheduleFailure("unexpected", "en", false, [])).toEqual({
      error: "The schedule could not be read.",
    });
    const protoErr = Object.assign(new Error("Response validation failed"), { name: "DaemonProtocolError" });
    const protoFormatted = formatHostScheduleFailure(protoErr, "en", true, []);
    expect(CJK.test(protoFormatted.error)).toBe(false);
    expect(protoFormatted.errorByLanguage?.["zh-CN"]).toContain("不支持定时任务");
    expect(protoFormatted.errorByLanguage?.en).toBe(protoFormatted.error);
    expect(hostScheduleCatalogError("host.schedules_timeout", "en", true)).toEqual({
      error: "Reading schedules timed out; this host did not answer in time.",
      errorByLanguage: {
        "zh-CN": "读取定时任务超时，该宿主机未及时应答。",
        en: "Reading schedules timed out; this host did not answer in time.",
      },
    });
    expect(hostScheduleCatalogError("host.schedules_timeout", "en", false)).toEqual({
      error: "Reading schedules timed out; this host did not answer in time.",
    });

    // 5. Agent REST ignores zh-CN header and omits errorByLanguage
    const agentRes = (await (await desk.app.request(
      `http://localhost/api/agent/v1/schedules?connectionId=${connId}`,
      { headers: { authorization: `Bearer ${adminToken}`, [FOLIO_LANGUAGE_HEADER]: "zh-CN" } },
    )).json()) as { hosts: Array<Record<string, unknown>> };
    expect(agentRes.hosts[0]?.error).toBe("The host is not connected.");
    expect(agentRes.hosts[0]).not.toHaveProperty("errorByLanguage");

    // 6. MCP list_schedules returns pure English and omits errorByLanguage
    const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [FOLIO_LANGUAGE_HEADER]: "zh-CN",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_schedules", arguments: { connectionId: connId } } }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain("The host is not connected.");
    expect(mcpText).not.toContain("errorByLanguage");
    expect(mcpText).not.toContain("宿主机当前未连接");
  });

  it("localizes template YAML parse error frames and dynamic stage validation labels", async () => {
    // 1. Direct parser error carries errorKey + errorParams
    let thrown: unknown;
    try {
      parseTemplateDocument("format: [unclosed");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TemplateDocumentError);
    const docErr = thrown as TemplateDocumentError;
    expect(docErr.errorKey).toBe("template.yaml_parse_located");
    expect(docErr.errorParams).toMatchObject({ line: expect.any(Number), column: expect.any(Number), detail: expect.any(String) });

    // 1b. Render assertions for all 4 YAML error frame keys (no Chinese leaked into English)
    expect(renderError("template.yaml_parse_located", "en", { line: 2, column: 5, detail: "Bad syntax" })).toBe("YAML line 2, column 5: Bad syntax");
    expect(renderError("template.yaml_parse_failed", "en", { detail: "Bad syntax" })).toBe("YAML Bad syntax");
    expect(renderError("template.yaml_unparseable_located", "en", { line: 2, column: 5 })).toBe("YAML line 2, column 5: could not parse.");
    expect(renderError("template.yaml_unparseable", "en")).toBe("YAML could not be parsed.");
    expect(renderError("template.yaml_unparseable_located", "zh", { line: 2, column: 5 })).toBe("YAML 第 2 行第 5 列：无法解析。");
    expect(renderError("template.yaml_unparseable", "zh")).toBe("YAML 无法解析。");

    // 2. HTTP import preview with broken YAML in human en vs zh-CN vs legacy (no header)
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const adminToken = await createAdminToken(desk, auth);

    const badYaml = "format: [unclosed\n";
    const enYaml = await desk.app.request("http://localhost/api/templates/import/preview", {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "http://localhost", "content-type": "application/yaml", [FOLIO_LANGUAGE_HEADER]: "en" },
      body: badYaml,
    });
    expect(enYaml.status).toBe(400);
    const enBody = (await enYaml.json()) as { error: { code: string; message: string; translations: { "zh-CN": { message: string }; en: { message: string } } } };
    expect(enBody.error.code).toBe("bad_yaml");
    expect(enBody.error.message).toMatch(/^YAML line \d+, column \d+: /);
    expect(CJK.test(enBody.error.message)).toBe(false);
    expect(enBody.error.translations["zh-CN"].message).toMatch(/^YAML 第 \d+ 行第 \d+ 列：/);

    const zhYaml = await desk.app.request("http://localhost/api/templates/import/preview", {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "http://localhost", "content-type": "application/yaml", [FOLIO_LANGUAGE_HEADER]: "zh-CN" },
      body: badYaml,
    });
    expect(zhYaml.status).toBe(400);
    const zhBody = (await zhYaml.json()) as { error: { code: string; message: string; translations: { "zh-CN": { message: string }; en: { message: string } } } };
    expect(zhBody.error.code).toBe("bad_yaml");
    expect(zhBody.error.message).toMatch(/^YAML 第 \d+ 行第 \d+ 列：/);
    expect(CJK.test(zhBody.error.translations.en.message)).toBe(false);

    const legacyYaml = await desk.app.request("http://localhost/api/templates/import/preview", {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "http://localhost", "content-type": "application/yaml" },
      body: badYaml,
    });
    expect(legacyYaml.status).toBe(400);
    const legacyBody = (await legacyYaml.json()) as { error: { code: string; message: string; translations?: unknown } };
    expect(legacyBody.error.code).toBe("bad_yaml");
    expect(legacyBody.error.message).toMatch(/^YAML 第 \d+ 行第 \d+ 列：/);
    expect(legacyBody.error).not.toHaveProperty("translations");

    // 3. Dynamic stage labels + new static labels translate with zero CJK
    for (const [zh, en] of [
      ["任务类型", "Task type"],
      ["模板交换包", "Template bundle"],
      ["导出时间", "Export timestamp"],
      ["思考档位", "Thinking level"],
      ["阶段 1", "Stage 1"],
      ["阶段 2的名称", "Stage 2 name"],
      ["阶段 3的说明", "Stage 3 description"],
      ["阶段 10的候选模型", "Stage 10 model candidates"],
      ["阶段 4的重绑提示", "Stage 4 rebind hints"],
    ] as const) {
      expect(fieldLabelEn(zh)).toBe(en);
    }

    // 4. Template share dynamic stage validation error via human en -> zero CJK
    const shareRes = await desk.app.request("http://localhost/api/templates/import/preview", {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "http://localhost", "content-type": "application/json", [FOLIO_LANGUAGE_HEADER]: "en" },
      body: JSON.stringify({
        format: "folio.workflow-template",
        schemaVersion: 1,
        template: {
          name: "T",
          description: "",
          maxRejects: 3,
          rejectLimitPrompt: "",
          archiveAgentOnStageDeliver: false,
          archiveWorkspaceOnWorkflowComplete: false,
          reuseStageAgent: true,
          stages: [{ position: 0, name: "", kind: "human_only", promptTemplate: "", defaultRejectPosition: null, allowAgentEditTask: false }],
        },
      }),
    });
    expect(shareRes.status).toBe(400);
    const shareBody = (await shareRes.json()) as { error: { message: string } };
    expect(shareBody.error.message).toContain("Stage 1 name");
    expect(CJK.test(shareBody.error.message)).toBe(false);

    // 5. MCP update_task_type empty taskTypeId -> zero CJK (and catalog label maps to "Task type")
    expect(renderError("field.required", "en", { label: "任务类型" })).toBe("Task type cannot be empty.");
    const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [FOLIO_LANGUAGE_HEADER]: "zh-CN",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "update_task_type", arguments: { taskTypeId: "   " } } }),
    });
    const mcpText = await mcpRes.text();
    expect(mcpText).toContain("taskTypeId cannot be empty.");
    expect(CJK.test(mcpText)).toBe(false);
  });
});
