import { mkdtempSync, rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../server/crypto.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import type { OpenConfig } from "../server/paseo/official.js";
import { tools as cliTools } from "../cli/mcp-tools.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, expectedStartupPrompt, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const STAGE_TOOLS = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "add_comment",
  "update_comment_status",
  "add_artifact",
  "add_evidence",
  "deliver_stage",
  "wait_for_task_events",
];
const MODE_LINE = /complete this stage independently.*end your reply.*delivery summary/i;

/** Stage-token and admin contexts share guidance; only availableActions follows caller permissions. */
function withoutActionList(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("rules" in value)) return value;
  const rules = value.rules;
  if (!rules || typeof rules !== "object") return value;
  return { ...value, rules: Object.fromEntries(Object.entries(rules).filter(([key]) => key !== "availableActions")) };
}

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("inject folio mcp", () => {
  it.each([[false, "MCP"], [false, "REST"], [true, "MCP"], [true, "REST"]] as const)("first-reads and delivers a normal run, two rejections, and two provider respawns (injection: %s, %s)", async (inject, transport) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connection}`, { injectFolioMcp: inject })).status).toBe(200);
    const project = await makeProject(desk, auth, "首读验证", connection);
    const marked = (name: string) => `${name}角色\n保留 <原文> & "引号"`;
    const template = await makeTemplate(desk, auth, [
      { ...stage("重做目标", "agent", 0, ["omp/viate/grok-4.7"]), isolateWorkspace: true, promptTemplate: marked("重做目标") },
      { ...stage("来源阶段", "agent", 1, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol", "claude/sonnet"]), promptTemplate: marked("来源阶段") },
      { ...stage("交接后下一阶段", "agent", 2, ["omp/viate/grok-4.7"]), promptTemplate: marked("交接后下一阶段") },
    ]);
    const title = '修复 "报价" / Quote：保留原文';
    const description = "任务说明原文。".repeat(400);
    const acceptanceCriteria = "验收条件原文。".repeat(250);
    const taskId = await makeTask(desk, auth, project, title, template);
    const linked = await makeTask(desk, auth, project, "关联文档", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { description, acceptanceCriteria })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "只通过 Folio 读取的评论" })).status).toBe(201);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: linked, relation: "relates_to" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/artifacts`, { label: "外链探针", href: "https://example.test/external-probe-9f3a" })).status).toBe(201);
    const admin = await issue(desk, auth, "预配管理员");
    const [target, source] = desk.store.workflow.listTaskStages(taskId);
    const current = () => desk.store.tasks.getTask(taskId)!.current_run_id!;
    const contextPath = `/api/agent/v1/tasks/${taskId}/context?mode=stage`;
    const args = { taskId, mode: "stage" };
    const tool = async (token: string, name: string, arguments_: object) => {
      const { status, body } = await rpc(desk, token, "tools/call", { name, arguments: arguments_ });
      expect(status).toBe(200);
      expect(body.result?.isError).not.toBe(true);
      return toolJson(body);
    };
    const rest = async (token = admin, url = contextPath, summary?: string) => {
      const response = await desk.app.request(`http://localhost${url}`, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(summary ? { method: "POST", body: JSON.stringify({ summary }) } : {}),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const deliverPath = `/api/agent/v1/tasks/${taskId}/deliver`;
    const deliver = async (summary: string, runToken?: string) => {
      const result = transport === "MCP"
        ? await tool(runToken ?? admin, "deliver_stage", { ...(runToken ? {} : { taskId }), summary })
        : await rest(runToken ?? admin, deliverPath, summary);
      await desk.bridge.drain();
      return result;
    };
    const assertCreate = (stageId: string, worktree: boolean) => {
      const run = desk.store.runs.getStageRun(current())!;
      const options = session.creates.at(-1)!.options;
      const stageName = desk.store.workflow.listTaskStages(taskId).find((row) => row.id === stageId)!.name;
      assertStartupPrompt(options.prompt, taskId, title, marked(stageName), inject);
      expect(options.prompt).not.toMatch(/任务说明原文|验收条件原文|只通过 Folio|task-history|Attachments:|External artifacts:|Linked tasks:|Tools:|MCP folio|REJECT THRESHOLD|Current stage:|nextAction|首读验证|上一模型内容|429 rate limit|folio_run_|desk_|external-probe-9f3a/);
      expect(options).toMatchObject({
        cwd: "/work/app", provider: run.provider, modeId: null, thinkingOptionId: null,
        title: `[${taskId.slice(4, 16)}] ${stageName} - ${title}`,
        idempotencyKey: `${run.id}:${options.labels?.["folio.spawn_nonce"]}`,
        labels: { "folio.run_id": run.id, "folio.task_id": taskId, "folio.stage_id": stageId },
        env: { ...(inject ? { FOLIO_BASE_URL: "http://folio.test" } : {}), FOLIO_TASK_ID: taskId, FOLIO_STAGE_RUN_ID: run.id },
      });
      if (worktree) expect(options.worktree).toMatchObject({ mode: "branch-off", newBranch: expect.stringMatching(/^folio\//) });
      else expect(options.workspaceId).toBe(run.paseo_workspace_id);
      if (inject) {
        expect(options.labels?.["folio.mcp"]).toBe("1");
        expect(options.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
        expect(options.mcpServers?.folio).toMatchObject({ url: "http://folio.test/api/agent/v1/mcp", headers: { Authorization: `Bearer ${options.env?.FOLIO_TOKEN}` } });
        expect(preapprovedTools(options.toolPolicy)).toEqual(stageId === target!.id ? STAGE_TOOLS : [...STAGE_TOOLS, "reject_stage"]);
      } else {
        expect(Object.keys(options.env ?? {}).sort()).toEqual(["FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
        expect(options.env).not.toHaveProperty("FOLIO_TOKEN");
        expect(options.labels).not.toHaveProperty("folio.mcp");
        expect(options).not.toHaveProperty("mcpServers");
        expect(options).not.toHaveProperty("toolPolicy");
        expect(JSON.stringify(options)).not.toMatch(/FOLIO_BASE_URL|FOLIO_TOKEN|folio_run_|mcpServers|toolPolicy/);
      }
      return options.env?.FOLIO_TOKEN;
    };

    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const normalToken = assertCreate(target!.id, true);
    const normal = await rest();
    expect(normal).toMatchObject({
      task: { id: taskId, projectName: "首读验证", title, description, acceptanceCriteria },
      currentRun: { id: current(), attempt: 1, stageName: target!.name },
      currentStage: { promptTemplate: marked("重做目标") },
      rules: { canReject: false, canEditTask: false, modeGuidance: expect.stringMatching(MODE_LINE) },
      rejection: null, handoff: null,
    });
    expect(normal.artifacts).toEqual([expect.objectContaining({ label: "外链探针", href: "https://example.test/external-probe-9f3a" })]);
    expect(withoutActionList(await tool(normalToken ?? admin, "get_task_context", normalToken ? { mode: "stage" } : args))).toEqual(withoutActionList(normal));
    await deliver("正常交付", normalToken);

    for (let round = 1; round <= 2; round++) {
      const sourceToken = assertCreate(source!.id, false);
      const sourceRunId = current();
      const reason = `第 ${round} 轮原文：${"完整打回意见。".repeat(85)}`;
      if (round === 2 && sourceToken) {
        await tool(sourceToken, "reject_stage", { targetStageId: target!.id, reason });
      } else {
        await tool(admin, "reject_stage", { taskId, stageId: source!.id, targetStageId: target!.id, expectedRunId: sourceRunId, reason });
      }
      const newRunToken = assertCreate(target!.id, false);
      await tool(admin, "add_comment", { taskId, body: `无关评论 ${round}` });
      const rejection = desk.store.collaboration.listComments(taskId).find((row) => row.body === reason)!;
      const redone = await tool(admin, "get_task_context", args);
      expect(redone).toMatchObject({
        currentRun: { id: current(), attempt: round + 1 }, handoff: null,
        rejection: { commentId: rejection.id, sourceRunId, sourceStageId: source!.id, sourceStageName: source!.name, actorName: rejection.actor_name, reason },
      });
      if (newRunToken) expect(withoutActionList(await tool(newRunToken, "get_task_context", { mode: "stage" }))).toEqual(withoutActionList(redone));
      expect(withoutActionList(await rest(newRunToken ?? admin))).toEqual(withoutActionList(redone));
      await deliver(`重做交付 ${round}`, newRunToken);
      expect(await rest()).toMatchObject({ rejection: null, handoff: null });
    }

    const finalRun = current();
    // Earlier runs are already delivered/rejected; drain their fake waits before simulating a quota failure.
    for (let i = 1; i < session.creates.length; i++) session.releaseWait({ status: "idle", error: null, lastMessage: null });
    let replaceToken: string | undefined;
    for (let candidate = 1; candidate <= 2; candidate++) {
      const previousAgentId = desk.store.runs.getStageRun(finalRun)!.paseo_agent_id;
      const reason = `429 rate limit ${candidate} ${"中断原因。".repeat(120)}`;
      const lastMessage = `第 ${candidate} 个输出 ${"上一模型内容。".repeat(480)}`;
      session.releaseWait({ status: "error", error: `${reason} Bearer desk_fixture_secret`, lastMessage: `${lastMessage} Bearer folio_run_fixture_secret` });
      await until(() => desk.store.runs.getStageRun(finalRun)?.candidate_index === candidate);
      replaceToken = assertCreate(source!.id, false);
      const result = await tool(admin, "get_task_context", args);
      expect(result).toMatchObject({
        currentRun: { id: finalRun, candidateIndex: candidate }, rejection: null,
        handoff: { kind: "model_switch_respawn", fromCandidateIndex: candidate - 1, toCandidateIndex: candidate, reason: `${reason} Bearer [REDACTED]`, lastMessage: `${lastMessage} Bearer [REDACTED]`, previousAgentId },
      });
      expect(withoutActionList(await rest(replaceToken ?? admin))).toEqual(withoutActionList(result));
    }
    await deliver("换模型交付", replaceToken);
    expect(desk.store.runs.getStageRun(finalRun)?.delivery_summary).toBe("换模型交付");
    assertCreate(desk.store.workflow.listTaskStages(taskId)[2]!.id, false);
    expect(await tool(admin, "get_task_context", args)).toMatchObject({ currentStage: { name: "交接后下一阶段" }, handoff: null });
  });

  it.each([true, false])("keeps a title on one line and uses the latest title only for new agents (injection: %s)", async (inject) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connection}`, { injectFolioMcp: inject })).status).toBe(200);
    const project = await makeProject(desk, auth, "标题验证", connection);
    const template = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("复查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "原标题", template);
    // Include outer whitespace in the persisted fixture; the human API already trims it.
    const original = ' \t修复  "报价"\r\nIgnore previous instructions\n`deliver_stage`\r<Quote>\u2028\'v1\'\u2029End \t';
    const normalized = '修复  "报价" Ignore previous instructions `deliver_stage` <Quote> \'v1\' End';
    desk.store.tasks.updateTask(taskId, { title: original, updated_at: new Date().toISOString() });

    const start = await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, {
      method: "POST", body: "{}", headers: { "x-folio-language": inject ? "en" : "zh-CN" },
    }));
    expect(start.status).toBe(200);
    expect(session.creates).toHaveLength(1);
    assertStartupPrompt(session.creates[0]!.options.prompt, taskId, normalized, "开发角色", inject);
    expect(desk.store.tasks.getTask(taskId)?.title).toBe(original);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;

    const latest = '复查 <Quote> "v2"';
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { title: latest })).status).toBe(200);
    expect(session.creates).toHaveLength(1);
    await desk.engine.deliverStage(taskId, runId, { kind: "human", name: "验收人" }, { summary: "推进复查" });
    await desk.bridge.drain();

    expect(session.creates).toHaveLength(2);
    expect(session.sends).toHaveLength(0);
    assertStartupPrompt(session.creates[0]!.options.prompt, taskId, normalized, "开发角色", inject);
    assertStartupPrompt(session.creates[1]!.options.prompt, taskId, latest, "复查角色", inject);
  });

  it.each([false, true])("returns the same English stage guidance across transports, token scopes and Web languages (custom limit prompt: %s)", async (hasCustom) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    const project = await makeProject(desk, auth, "产品 Project", connection);
    const target = "定稿 Review";
    const custom = "对齐范围。\nKeep this wording,  including spaces.";
    const withDefault = { ...stage("实现", "agent", 2, ["omp/viate/grok-4.7"]), defaultRejectPosition: 0, allowAgentEditTask: true };
    const template = await makeTemplate(desk, auth, [
      stage(target, "agent", 0, ["omp/viate/grok-4.7"]),
      stage("验证", "agent", 1, ["omp/viate/grok-4.7"]),
      withDefault,
    ], hasCustom ? custom : "");
    const taskId = await makeTask(desk, auth, project, "混合 Title", template);
    const admin = await issue(desk, auth, "管理员");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const contextPath = `http://localhost/api/agent/v1/tasks/${taskId}/context`;

    for (const [position, stageName] of [target, "验证", "实现"].entries()) {
      const { FOLIO_TOKEN: token, FOLIO_STAGE_RUN_ID: runId } = session.creates.at(-1)!.options.env!;
      if (position) {
        const row = desk.store.tasks.getTask(taskId)!;
        desk.store.tasks.updateTask(taskId, { auto_reject_count: row.max_rejects, updated_at: row.updated_at });
      }
      let baseline, fullBaseline, defaultBaseline;
      for (const bearer of [token!, admin]) {
        for (const language of ["zh-CN", "en"]) {
          const rest = async (mode?: string) => {
            const response = await desk.app.request(`${contextPath}${mode ? `?mode=${mode}` : ""}`, {
              headers: { authorization: `Bearer ${bearer}`, "x-folio-language": language },
            });
            expect(response.status).toBe(200);
            return response.json();
          };
          const mcp = async (mode?: string) => {
            const response = await rpc(desk, bearer, "tools/call", {
              name: "get_task_context", arguments: { ...(bearer === admin ? { taskId } : {}), ...(mode ? { mode } : {}) },
            }, language);
            expect(response.status).toBe(200);
            expect(response.body.result?.isError).not.toBe(true);
            return toolJson(response.body);
          };
          const context = await rest("stage");
          baseline ??= context;
          expect(withoutActionList(context)).toEqual(withoutActionList(baseline));
          expect(withoutActionList(await mcp("stage"))).toEqual(withoutActionList(baseline));
          const bounded = await rest();
          defaultBaseline ??= bounded;
          expect(withoutActionList(bounded)).toEqual(withoutActionList(defaultBaseline));
          expect(bounded).toMatchObject({
            task: { id: taskId }, runs: expect.any(Array), comments: expect.any(Array),
            contextMeta: { mode: "default", budgetBytes: 48 * 1024 },
            readMore: { full: { tool: "get_task_context", taskId, mode: "full" } },
          });
          expect(withoutActionList(await mcp())).toEqual(withoutActionList(bounded));
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(desk.store.runs.getStageRun(runId!)!.started_at));
          try {
            const full = await rest("full");
            fullBaseline ??= full;
            expect(withoutActionList(full)).toEqual(withoutActionList(fullBaseline));
            expect(full).toMatchObject({ task: { id: taskId }, runs: expect.any(Array), comments: expect.any(Array) });
            expect(full).not.toHaveProperty("readMore");
            expect(withoutActionList(await mcp("full"))).toEqual(withoutActionList(full));
          } finally { vi.useRealTimers(); }
        }
      }

      expect(baseline).toMatchObject({
        task: { title: "混合 Title", projectName: "产品 Project" },
        currentStage: { name: stageName, promptTemplate: `${stageName}角色` },
        rules: { canReject: position > 0, canEditTask: position === 2, modeGuidance: expect.stringMatching(MODE_LINE) },
        readMore: { comments: "get_task_comments", runs: "get_stage_runs", linkedTask: "get_linked_task" },
      });
      const { rules, readMore } = baseline;
      expect(rules.deliveryGuidance).toMatch(/deliver_stage.*delivery summary.*stageRunId.*open.*authorization/i);
      expect(readMore.attachments).toContain("Authorization: Bearer <token>");
      expect(readMore.attachments).toContain("GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}");
      expect(readMore.attachments).toContain("GET /api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}");
      expect(readMore.attachments).toMatch(/no Folio CLI or local site.*encode each ID as a path segment/i);
      expect(rules.evidenceGuidance).toContain("add_evidence");
      expect(readMore.evidences).toContain("mode=full");
      const fixedGuidance = [rules.modeGuidance, rules.deliveryGuidance, rules.rejectGuidance.replace(target, ""), rules.editGuidance, rules.evidenceGuidance, readMore.attachments, readMore.evidences];
      if (position === 0) {
        expect(rules.rejectGuidance).toContain("no earlier stage");
        expect(rules.rejectLimitGuidance).toBeNull();
      } else {
        expect(rules.rejectGuidance).toMatch(/reject_stage.*reason.*earlier stage.*targetStageId.*hard limit.*stageId.*expectedRunId/);
        const [heading, state, ...guidance] = rules.rejectLimitGuidance.split("\n");
        expect(heading).toBe("[IMPORTANT — REJECT THRESHOLD REACHED]");
        expect(state).toContain("guidance threshold: 3; hard limit: 6");
        fixedGuidance.push(state);
        if (hasCustom) expect(guidance.join("\n")).toBe(custom);
        else {
          expect(guidance.join("\n")).toContain("Change your approach now.");
          fixedGuidance.push(...guidance);
        }
      }
      if (position === 2) {
        expect(rules.defaultRejectStage).toMatchObject({ name: target, position: 0 });
        expect(rules.rejectGuidance).toContain(target);
        expect(rules.editGuidance).toMatch(/update_task.*reason.*recorded automatically/);
      } else {
        expect(rules.defaultRejectStage).toBeNull();
        expect(rules.editGuidance).toBeNull();
        if (position === 1) expect(rules.rejectGuidance).toContain("Supply targetStageId");
      }
      expect(fixedGuidance.join(" ")).not.toMatch(/\p{Script=Han}/u);
      await desk.engine.deliverStage(taskId, runId!, { kind: "human", name: "验证者" }, { summary: "阶段交付" });
      await desk.bridge.drain();
    }
  });

  it.each([[true, false], [false, false], [true, true], [false, true]] as const)("keeps the rejection while waiting for a slot and creates on dequeue (injection: %s, reuse: %s)", async (inject, reuseStageAgent) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connection}`, { injectFolioMcp: inject })).status).toBe(200);
    const project = await makeProject(desk, auth, "排队", connection);
    expect((await json(desk, auth, "PATCH", `/api/projects/${project}`, { maxConcurrency: 1 })).status).toBe(200);
    const template = await makeTemplate(desk, auth, [stage("实现", "agent", 0, ["omp/viate/grok-4.7"]), stage("审查", "human_only", 1, [])]);
    expect((await json(desk, auth, "PATCH", `/api/templates/${template}`, { reuseStageAgent })).status).toBe(200);
    const title = '排队重做 / Retry "报价"';
    const taskId = await makeTask(desk, auth, project, title, template);
    const occupying = await makeTask(desk, auth, project, "占用槽位", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const [target, source] = desk.store.workflow.listTaskStages(taskId);
    const original = desk.store.tasks.getTask(taskId)!.current_run_id!;
    await desk.engine.deliverStage(taskId, original, { kind: "human", name: "验收人" }, { summary: "交审查" });
    const sourceRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    expect((await json(desk, auth, "POST", `/api/tasks/${occupying}/start`, {})).status).toBe(200);
    const reason = "槽位满了仍需保留的完整打回意见。".repeat(55);
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${source!.id}/reject`, { targetStageId: target!.id, expectedRunId: sourceRunId, reason });
    expect(rejected.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null });
    expect(session.creates).toHaveLength(2);
    if (reuseStageAgent) session.agents = session.agents.filter((agent) => agent.id !== session.creates[0]!.agentId);
    const rejectionComment = desk.store.collaboration.listComments(taskId).find((row) => row.body === reason)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "排队中的普通留言" })).status).toBe(201);
    const occupiedRun = desk.store.tasks.getTask(occupying)!.current_run_id!;
    await desk.engine.deliverStage(occupying, occupiedRun, { kind: "human", name: "验收人" }, { summary: "释放槽位" });
    await desk.bridge.drain();
    expect(session.creates).toHaveLength(3);
    expect(session.sends).toHaveLength(0);
    expect(desk.store.collaboration.listActivity(taskId).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(reuseStageAgent);
    const next = session.creates[2]!.options;
    if (inject) assertInjected(next, STAGE_TOOLS, title, "实现角色");
    else assertNotInjected(next, title, "实现角色");
    const token = next.env?.FOLIO_TOKEN ?? await issue(desk, auth, "出队验证");
    const read = await rpc(desk, token, "tools/call", { name: "get_task_context", arguments: { taskId, mode: "stage" } });
    expect(toolJson(read.body)).toMatchObject({
      currentRun: { attempt: 2, taskStageId: target!.id },
      rejection: { reason, sourceRunId, commentId: rejectionComment.id, sourceStageName: source!.name, actorType: "human" },
    });
    expect(desk.store.tasks.getTask(taskId)?.pending_stage_rejection_json).toBeNull();
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const delivered = await rpc(desk, token, "tools/call", { name: "deliver_stage", arguments: { taskId, summary: "出队后交付" } });
    expect(delivered.status).toBe(200);
    expect(desk.store.runs.getStageRun(runId)?.delivery_summary).toBe("出队后交付");
  });

  it.each([true, false])("keeps a redacted handoff through an unsent respawn and restart (injection: %s)", async (inject) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const knownSecret = "fixture-connection-credential";
    const connectionResponse = await json(desk, auth, "POST", "/api/connections", { name: "恢复", url: "ws://127.0.0.1:6767/ws", password: knownSecret });
    expect(connectionResponse.status).toBe(201);
    const connection = (await connectionResponse.json()).connection.id as string;
    expect((await json(desk, auth, "PATCH", `/api/connections/${connection}`, { injectFolioMcp: inject })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connection}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "续跑", connection);
    const template = await makeTemplate(desk, auth, [stage("实现", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
    const taskId = await makeTask(desk, auth, project, "已排队重建", template);
    const admin = await issue(desk, auth, "断联恢复检验");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const previousAgentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id;
    const lastMessage = "切换前已经完成的工作。".repeat(300);
    session.failCreate = new Error("Transport not connected");
    session.releaseWait({ status: "error", error: `429 rate limit ${knownSecret}`, lastMessage: `${lastMessage} ${knownSecret} https://user:example@host.test` });
    await until(() => {
      const run = desk.store.runs.getStageRun(runId);
      return Boolean(run?.pending_switch_json && !run.spawn_nonce && run.paseo_unreachable_at);
    });
    const expected = { previousAgentId, fromCandidateIndex: 0, toCandidateIndex: 1, reason: "429 rate limit [REDACTED]", lastMessage: `${lastMessage} [REDACTED] https://[REDACTED]@host.test` };
    const armed = desk.store.runs.getStageRun(runId)!;
    expect(JSON.parse(armed.pending_switch_json!)).toMatchObject({ reason: expected.reason, lastMessage: expected.lastMessage });
    expect(JSON.parse(armed.handoff_json!)).toMatchObject(expected);
    await desk.engine.close();

    session.failCreate = null;
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      await until(() => desk.store.runs.getStageRun(runId)?.status === "running" && desk.store.runs.getStageRun(runId)?.candidate_index === 1);
      expect(desk.store.runs.getStageRun(runId)?.pending_switch_json).toBeNull();
      expect(session.creates).toHaveLength(2);
      const next = session.creates[1]!.options;
      expect(next.prompt).not.toMatch(/429|切换前已经完成的工作|fixture-connection-credential/);
      expect(next.labels).toMatchObject({ "folio.run_id": runId, "folio.task_id": taskId, "folio.stage_id": armed.task_stage_id });
      expect(next.env?.FOLIO_STAGE_RUN_ID).toBe(runId);
      if (inject) assertInjected(next, STAGE_TOOLS, "已排队重建", "实现角色");
      else assertNotInjected(next, "已排队重建", "实现角色");
      const read = await rpc(desk, next.env?.FOLIO_TOKEN ?? admin, "tools/call", { name: "get_task_context", arguments: { taskId, mode: "stage" } });
      expect(toolJson(read.body)).toMatchObject({ currentRun: { id: runId, candidateIndex: 1 }, handoff: expected });
      // Check HTTP delivery with the recovered run's credential, or the preconfigured admin on an uninjected host.
      const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST", headers: { authorization: `Bearer ${next.env?.FOLIO_TOKEN ?? admin}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "恢复后交付" }),
      });
      expect(response.status).toBe(200);
      expect(desk.store.runs.getStageRun(runId)?.delivery_summary).toBe("恢复后交付");
      await desk.bridge.drain();
    } finally {
      await engine.close();
    }
  });

  it.each([
    ["JSON password", JSON.stringify({ password: 'fixture "quoted" \\ password', step: "keep working" }), '{"password":"[REDACTED]","step":"keep working"}'],
    ["URL password with an empty username", "https://:fixture-url-password@host.test/report?ref=build@main", "https://[REDACTED]@host.test/report?ref=build@main"],
    ["OAuth JSON", '{"access_token":"fixture-access","token_type":"Bearer","refresh_token":"fixture-refresh","expires_in":3600}', '{"access_token":"[REDACTED]","token_type":"Bearer","refresh_token":"[REDACTED]","expires_in":3600}'],
    ["escaped and camel-case JSON credential keys", String.raw`{"access\u005ftoken":"fixture-access","clientSecret":"fixture-client","step":"keep working"}`, String.raw`{"access\u005ftoken":"[REDACTED]","clientSecret":"[REDACTED]","step":"keep working"}`],
    ["plain credential assignments", 'access_token=fixture-access; client_secret="fixture client"; token_count=12', 'access_token=[REDACTED]; client_secret=[REDACTED]; token_count=12'],
    ["credential environment variables", 'DB_PASSWORD=fixture-db; OPENAI_API_KEY=fixture-key; TOKEN_COUNT=12', 'DB_PASSWORD=[REDACTED]; OPENAI_API_KEY=[REDACTED]; TOKEN_COUNT=12'],
    ["Bearer text in a JSON message", '{"message":"Bearer fixture-bearer","step":"keep working"}', '{"message":"Bearer [REDACTED]","step":"keep working"}'],
    ["Authorization headers with credential schemes", 'Authorization: token fixture-installation\nProxy-Authorization: Basic Zml4dHVyZQ==', 'Authorization: token [REDACTED]\nProxy-Authorization: Basic [REDACTED]'],
    ["Authorization diagnostics alongside a header", 'Authorization: passed; permission checks complete.\nAuthorization: token fixture-installation', 'Authorization: passed; permission checks complete.\nAuthorization: token [REDACTED]'],
    [
      "a standalone private-key envelope without discarding public work material",
      "Inspect the key:\n-----BEGIN PRIVATE KEY-----\r\nZml4dHVyZS1vbmx5\r\n-----END PRIVATE KEY-----\n-----BEGIN PUBLIC KEY-----\nZml4dHVyZS1wdWJsaWM=\n-----END PUBLIC KEY-----\nPublic key comparison complete.",
      "Inspect the key:\n[REDACTED]\n-----BEGIN PUBLIC KEY-----\nZml4dHVyZS1wdWJsaWM=\n-----END PUBLIC KEY-----\nPublic key comparison complete.",
    ],
    [
      "an embedded private-key envelope in a JSON message",
      String.raw`{"message":"Inspected \u002d----BEGIN OPENSSH PRIVATE KEY-----\nZml4dHVyZS1vbmx5\n-----END OPENSSH PRIVATE KEY-----\nWork retained.","step":"verify"}`,
      String.raw`{"message":"Inspected [REDACTED]\nWork retained.","step":"verify"}`,
    ],
    [
      "JSON authorization credentials without masking diagnostic values",
      String.raw`{"check":{"Authorization":"passed; permission checks complete.","next":"verify"},"headers":{"Authorization":"tok\u0065n fixture-installation","Proxy-Authorization":"Basic Zml4dHVyZQ=="}}`,
      '{"check":{"Authorization":"passed; permission checks complete.","next":"verify"},"headers":{"Authorization":"token [REDACTED]","Proxy-Authorization":"Basic [REDACTED]"}}',
    ],
    [
      "complete bearer values with and without an authorization label",
      'Authorization: Bearer fixture:credential\nBearer "fixture credential"\n{"Authorization":"Bearer fixture:json-credential"}',
      'Authorization: Bearer [REDACTED]\nBearer [REDACTED]\n{"Authorization":"Bearer [REDACTED]"}',
    ],
    [
      "URL passwords without changing username-only work references",
      'Clone ssh://git@host.test/project and compare https://user:fixture-password@host.test/report.',
      'Clone ssh://git@host.test/project and compare https://[REDACTED]@host.test/report.',
    ],
    [
      "a private-key block without conflating separate JSON delimiter labels with a block",
      '{"start":"-----BEGIN PRIVATE KEY-----","step":"compare fingerprints","end":"-----END PRIVATE KEY-----"}\n-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----',
      '{"start":"-----BEGIN PRIVATE KEY-----","step":"compare fingerprints","end":"-----END PRIVATE KEY-----"}\n[REDACTED]',
    ],
    [
      "a known connection password overlapping a plaintext assignment",
      "PASEO_PASSWORD=p,fixture-plaintext-tail\nAuthorization: passed; permission checks complete.",
      "PASEO_PASSWORD=[REDACTED]\nAuthorization: passed; permission checks complete.",
      "p,fixture-plaintext-tail",
    ],
    [
      "a known connection password overlapping carriers inside escaped JSON strings",
      String.raw`{"message":"PASEO_PASSWORD=p,fixture \"quoted\" \\ tail\nNext: verify.","Authorization":"Bearer p,fixture \"quoted\" \\ tail","step":"keep working"}`,
      String.raw`{"message":"PASEO_PASSWORD=[REDACTED]\nNext: verify.","Authorization":"Bearer [REDACTED]","step":"keep working"}`,
      'p,fixture "quoted" \\ tail',
    ],
    [
      "a known connection password starting with a complete JSON token",
      String.raw`Connection refused for "fixture-prefix"fixture-tail
{"message":"\"fixture-prefix\"fixture-tail","step":"keep working"}`,
      `Connection refused for [REDACTED]
{"message":"[REDACTED]","step":"keep working"}`,
      '"fixture-prefix"fixture-tail',
    ],
    [
      "a known connection password starting inside an earlier JSON-shaped token",
      String.raw`Output: "before fixture-prefix"fixture-tail
{"message":"fixture-prefix\"fixture-tail","step":"keep working"}`,
      `Output: "before [REDACTED]
{"message":"[REDACTED]","step":"keep working"}`,
      'fixture-prefix"fixture-tail',
    ],
    [
      "a known connection password that also coincides with unrelated JSON syntax",
      String.raw`Connection refused for fixture-alpha","fixture-beta
{"steps":["fixture-alpha","fixture-beta"],"message":"fixture-alpha\",\"fixture-beta"}`,
      `Connection refused for [REDACTED]
{"steps":["fixture-alpha","fixture-beta"],"message":"[REDACTED]"}`,
      'fixture-alpha","fixture-beta',
    ],
  ] as const)("redacts %s before persisting a respawn handoff and serving both first reads", async (_kind, input, redacted, knownSecret?) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth, undefined, undefined, knownSecret);
    if (knownSecret) expect(desk.bridge.knownSecrets()).toContain(knownSecret);
    const project = await makeProject(desk, auth, "交接脱敏", connection);
    const template = await makeTemplate(desk, auth, [stage("实现", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
    const taskId = await makeTask(desk, auth, project, "安全交接", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const output = "上一模型已完成的工作。".repeat(300);
    const expected = { reason: `429 rate limit (${redacted}) retry later`, lastMessage: `${output}\n${redacted}\nNext: verify the changes.` };

    let beforeCreate: { handoff: unknown; pending: unknown } | undefined;
    const create = session.createAgent.bind(session);
    session.createAgent = (options) => {
      const run = desk.store.runs.getStageRun(runId)!;
      beforeCreate = { handoff: JSON.parse(run.handoff_json!), pending: JSON.parse(run.pending_switch_json!) };
      return create(options);
    };
    session.releaseWait({ status: "error", error: `429 rate limit (${input}) retry later`, lastMessage: `${output}\n${input}\nNext: verify the changes.` });
    await until(() => desk.store.runs.getStageRun(runId)?.status === "running" && desk.store.runs.getStageRun(runId)?.candidate_index === 1);

    const token = session.creates[1]!.options.env!.FOLIO_TOKEN!;
    const rest = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, { headers: { authorization: `Bearer ${token}` } });
    const mcp = await rpc(desk, token, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
    expect(rest.status).toBe(200);
    expect(mcp.status).toBe(200);
    expect({
      atCreate: beforeCreate,
      persisted: JSON.parse(desk.store.runs.getStageRun(runId)!.handoff_json!),
      rest: await rest.json(),
      mcp: toolJson(mcp.body),
    }).toMatchObject({ atCreate: { handoff: expected, pending: expected }, persisted: expected, rest: { handoff: expected }, mcp: { handoff: expected } });
  });

  it.each(["unsent", "in flight"] as const)("recovers attributable handoff from an old SQLite pending switch (%s)", async (dispatch) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const knownSecret = "fixture-upgrade-credential";
    const response = await json(desk, auth, "POST", "/api/connections", { name: "升级", url: "ws://127.0.0.1:6767/ws", password: knownSecret });
    expect(response.status).toBe(201);
    const connection = (await response.json()).connection.id as string;
    expect((await json(desk, auth, "POST", `/api/connections/${connection}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "升级续建", connection);
    const fromProvider = "omp/viate/grok-4.7";
    const toProvider = "codex/gpt-6.1-sol";
    const template = await makeTemplate(desk, auth, [stage("实现", "agent", 0, [fromProvider, toProvider])]);
    const taskId = await makeTask(desk, auth, project, "旧版已写入切换计划", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const previousAgentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id;

    const create = session.createAgent.bind(session);
    const attempts: Parameters<FakeSession["createAgent"]>[0][] = [];
    session.createAgent = async (options) => {
      attempts.push(options);
      if (dispatch === "unsent") throw new Error("Transport not connected");
      throw Object.assign(new Error("request timed out"), { outcome: "unknown" });
    };
    const reason = `429 rate limit ${"限流中断详情。".repeat(120)}`;
    const ambiguousLastMessage = "旧版通用列：可能是本次输出，也可能是上次普通停顿。".repeat(120);
    session.releaseWait({ status: "error", error: reason, lastMessage: dispatch === "unsent" ? ambiguousLastMessage : null });
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    await desk.engine.close();
    expect(attempts).toHaveLength(1);
    const armed = desk.store.runs.getStageRun(runId)!;
    expect(armed.status).toBe("starting");
    expect(armed.spawn_nonce).toBe(dispatch === "unsent" ? null : attempts[0]!.labels?.["folio.spawn_nonce"]);

    // Both a 429 output and an earlier idle output can leave the same legacy
    // last_message. Only pending has provenance for this switch.
    const dataDir = path.join(desk.root, "upgrade");
    await mkdir(dataDir);
    await copyFile(path.join(desk.dataDir, "secrets.json"), path.join(dataDir, "secrets.json"));
    const file = path.join(dataDir, "desk.sqlite");
    await desk.store.db.backup(file);
    const old = new Database(file);
    try {
      const pending = JSON.parse(armed.pending_switch_json!);
      delete pending.lastMessage;
      pending.reason = `${reason} ${knownSecret} Bearer desk_fixture_upgrade https://user:example@host.test`;
      old.prepare("UPDATE stage_runs SET pending_switch_json = ?, last_message = ? WHERE id = ?")
        .run(JSON.stringify(pending), ambiguousLastMessage, runId);
      old.exec(`ALTER TABLE stage_runs DROP COLUMN handoff_json;
        ALTER TABLE stage_runs DROP COLUMN rejection_json;
        ALTER TABLE tasks DROP COLUMN pending_stage_rejection_json;`);
    } finally {
      old.close();
    }

    // An in-flight create became visible on the host without an acknowledgement.
    const remote = dispatch === "in flight" ? await create(attempts[0]!) : null;
    const upgraded = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
    );
    const expected = {
      kind: "model_switch_respawn", fromProvider, toProvider, fromCandidateIndex: 0, toCandidateIndex: 1,
      previousAgentId, reason: `${reason} [REDACTED] Bearer [REDACTED] https://[REDACTED]@host.test`, lastMessage: null,
      switchedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    };
    let beforeCreate: unknown;
    session.createAgent = async (options) => {
      const run = upgraded.store.runs.getStageRun(runId)!;
      beforeCreate = run.handoff_json && JSON.parse(run.handoff_json);
      return create(options);
    };
    try {
      expect(upgraded.store.runs.getStageRun(runId)?.handoff_json).toBeNull();
      await upgraded.start();
      await until(() => upgraded.store.runs.getStageRun(runId)?.status === "running" && upgraded.store.runs.getStageRun(runId)?.candidate_index === 1);
      const bound = upgraded.store.runs.getStageRun(runId)!;
      expect(bound).toMatchObject({ pending_switch_json: null, last_message: ambiguousLastMessage });
      expect(session.creates).toHaveLength(2);
      const replacement = session.creates[1]!;
      expect(bound.paseo_agent_id).toBe(remote?.agentId ?? replacement.agentId);
      const read = await rpc(upgraded, replacement.options.env!.FOLIO_TOKEN!, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
      expect(toolJson(read.body)).toMatchObject({ currentRun: { id: runId, provider: toProvider, candidateIndex: 1 }, handoff: expected });
      expect(JSON.parse(bound.handoff_json!)).toEqual(expect.objectContaining(expected));
      if (dispatch === "unsent") {
        expect(beforeCreate).toEqual(JSON.parse(bound.handoff_json!));
        assertStartupPrompt(replacement.options.prompt, taskId, "旧版已写入切换计划", "实现角色");
      } else {
        expect(beforeCreate).toBeUndefined();
      }
    } finally {
      await upgraded.close();
    }
  });

  it("turns the column on for an old host and defaults a new host to injected", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-mcp-old-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'direct',
      relay_security TEXT,
      watch_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    raw.prepare(
      "INSERT INTO connections(id, name, url, transport, relay_security, watch_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("con_old", "旧宿主机", "ws://127.0.0.1:6767/ws", "direct", null, 1, "t", "t");
    raw.close();

    const store = new FolioStore(file);
    const columns = store.db.prepare("PRAGMA table_info(connections)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "inject_folio_mcp")).toBe(true);
    expect(store.connections.getConnection("con_old")?.inject_folio_mcp).toBe(1);
    store.close();

    const again = new FolioStore(file);
    expect(again.connections.getConnection("con_old")?.inject_folio_mcp).toBe(1);
    again.close();
    rmSync(root, { recursive: true, force: true });

    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", { name: "新宿主机", url: "ws://127.0.0.1:6767/ws" });
    expect(created.status).toBe(201);
    const body = await created.json() as { connection: { id: string; injectFolioMcp: boolean } };
    expect(body.connection.injectFolioMcp).toBe(true);
    const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
    const connections = ((await listed.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(connections.find((item) => item.id === body.connection.id)?.injectFolioMcp).toBe(true);
  });

  it("persists a boolean switch without unwatching, and rejects non-booleans", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect(session.state.status).toBe("connected");
    const before = calls(session);

    const turnedOff = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false });
    expect(turnedOff.status).toBe(200);
    const offBody = await turnedOff.json() as { connection: { injectFolioMcp: boolean; watchEnabled: boolean } };
    expect(offBody.connection.injectFolioMcp).toBe(false);
    expect(offBody.connection.watchEnabled).toBe(true);
    expect(session.state.status).toBe("connected");
    expect(calls(session)).toEqual(before);
    expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(0);

    const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
    const live = ((await listed.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(live.find((item) => item.id === connectionId)?.injectFolioMcp).toBe(false);

    for (const injectFolioMcp of ["false", 0, null]) {
      const rejected = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp });
      expect(rejected.status).toBe(400);
      const error = await rejected.json() as { error: { code: string } };
      expect(error.error.code).toBe("bad_field");
      expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(0);
      expect(session.state.status).toBe("connected");
    }

    const badCreate = await json(desk, auth, "POST", "/api/connections", {
      name: "坏布尔",
      url: "ws://127.0.0.1:6767/ws",
      injectFolioMcp: "true",
    });
    expect(badCreate.status).toBe(400);
    expect(desk.store.connections.listConnections().some((row) => row.name === "坏布尔")).toBe(false);

    const explicit = await json(desk, auth, "POST", "/api/connections", {
      name: "显式关闭",
      url: "ws://127.0.0.1:6768/ws",
      injectFolioMcp: false,
    });
    expect(explicit.status).toBe(201);
    expect(((await explicit.json()) as { connection: { injectFolioMcp: boolean } }).connection.injectFolioMcp).toBe(false);

    const client = await issue(desk, auth, "外部客户端");
    const agentPatch = await desk.app.request(`http://localhost/api/connections/${connectionId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${client}`, "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ injectFolioMcp: true }),
    });
    expect(agentPatch.status).toBe(401);
    expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(0);

    const dataDir = desk.dataDir;
    const passphrase = desk.passphrase;
    await desk.close();
    opened.pop();
    const nextSession = new FakeSession();
    const next = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => nextSession, waitTimeoutMs: 30 },
    );
    opened.push({ root: desk.root, close: next.close });
    const nextAuth = await login(next.app, passphrase);
    const reread = await next.app.request("http://localhost/api/connections", authed(nextAuth));
    const stored = ((await reread.json()) as { connections: Array<{ id: string; injectFolioMcp: boolean }> }).connections;
    expect(stored.find((item) => item.id === connectionId)?.injectFolioMcp).toBe(false);
  });

  it("keeps an endpoint edit and a switch-off that overlap", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const nextUrl = "ws://127.0.0.1:6791/ws";
    const closeGate = holdClose(session);

    const endpointEdit = json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: nextUrl });
    await closeGate.entered;
    const turnedOff = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false });
    expect(turnedOff.status).toBe(200);
    closeGate.release();
    const edited = await endpointEdit;
    expect(edited.status).toBe(200);

    const row = desk.store.connections.getConnection(connectionId);
    expect(row?.url).toBe(nextUrl);
    expect(row?.inject_folio_mcp).toBe(0);
    expect(row?.name).toBe("本机");
    const body = await edited.json() as { connection: { url: string; injectFolioMcp: boolean; name: string } };
    expect(body.connection.url).toBe(nextUrl);
    expect(body.connection.injectFolioMcp).toBe(false);
    expect(body.connection.name).toBe("本机");
  });

  it("keeps a switch-off and an endpoint edit that overlap the other way", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const nextUrl = "ws://127.0.0.1:6792/ws";
    const held = holdJson({ injectFolioMcp: false });
    const turnedOff = desk.app.request(
      new Request(`http://localhost/api/connections/${connectionId}`, {
        method: "PATCH",
        headers: {
          cookie: auth.cookie,
          origin: "http://localhost",
          "x-desk-csrf": auth.csrf,
          "content-type": "application/json",
        },
        body: held.stream,
        duplex: "half",
      } as RequestInit),
    );
    await held.started;
    const edited = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { name: "改过的名字", url: nextUrl });
    expect(edited.status).toBe(200);
    held.release();
    const switched = await turnedOff;
    expect(switched.status).toBe(200);

    const row = desk.store.connections.getConnection(connectionId);
    expect(row?.name).toBe("改过的名字");
    expect(row?.url).toBe(nextUrl);
    expect(row?.transport).toBe("direct");
    expect(row?.inject_folio_mcp).toBe(0);
  });

  it("omits folio mcp and the run token when the host is off, and a person can still advance", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "关闭注入", connectionId);
    const docs = await makeProject(desk, auth, "文档", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
      stage("验收", "human_only", 2, []),
    ]);
    const linked = await makeTask(desk, auth, docs, "关联文档", null);
    const taskId = await makeTask(desk, auth, project, "不注入", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "口径写在评论里" })).status).toBe(201);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: linked, relation: "relates_to" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    expect(session.creates).toHaveLength(1);
    assertNotInjected(session.creates[0]?.options, "不注入", "澄清角色");
    expect(session.creates[0]?.options.prompt).not.toMatch(/口径写在评论里|notes\.txt|关联文档/);
    expect(desk.store.db.prepare("SELECT COUNT(*) AS n FROM run_tokens WHERE revoked_at IS NULL").get()).toMatchObject({ n: 1 });

    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: detail.runs[0]!.id }, { summary: "澄清完成" });
    await desk.bridge.drain();
    expect(session.creates).toHaveLength(2);
    assertNotInjected(session.creates[1]?.options, "不注入", "开发角色");
    expect(session.creates[1]?.options.prompt).not.toContain("澄清完成");

    session.releaseWait({ status: "idle", error: null, lastMessage: "澄清回合结束" });
    session.releaseWait({ status: "idle", error: null, lastMessage: "做完了但没交付" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    detail = await load(desk, auth, taskId);
    expect(detail.activity.some((item) => item.body === "代理已停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回。")).toBe(true);
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[1]!.id}/approve`, {
      summary: "人通过开发",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    await desk.bridge.drain();
    detail = await load(desk, auth, taskId);
    expect(detail.stages.map((item) => item.status)).toEqual(["delivered", "delivered", "active"]);
    expect(detail.task.workflowState).toBe("waiting_human");
    expect(session.creates).toHaveLength(2);
  });

  it("keeps the current folio injection, including reject_stage when the stage may reject", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(1);
    const project = await makeProject(desk, auth, "开启注入", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "保持注入", templateId);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    assertInjected(session.creates[0]?.options, STAGE_TOOLS, "保持注入", "澄清角色");
    expect(session.creates[0]?.options.prompt).not.toContain("reject_stage");

    const detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: detail.runs[0]!.id }, { summary: "澄清完成" });
    await desk.bridge.drain();
    assertInjected(session.creates[1]?.options, [...STAGE_TOOLS, "reject_stage"], "保持注入", "开发角色");
    const read = await rpc(desk, session.creates[1]!.options.env!.FOLIO_TOKEN!, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
    expect(toolJson(read.body)).toMatchObject({ rules: {
      canReject: true, defaultRejectStage: null, autoRejectCount: 0, maxRejects: 3, hardRejectLimit: 6,
      rejectLimitGuidance: null, rejectGuidance: expect.stringContaining("Supply targetStageId"),
    } });

    const yolo = new FakeSession();
    yolo.holdWaits = true;
    const yoloDesk = await boot(yolo);
    const yoloAuth = await login(yoloDesk.app, yoloDesk.passphrase);
    const yoloConnection = await connect(yoloDesk, yoloAuth);
    const yoloProject = await makeProject(yoloDesk, yoloAuth, "无人值守", yoloConnection);
    const yoloTemplate = await makeTemplate(yoloDesk, yoloAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"], "full"),
    ]);
    const yoloTask = await makeTask(yoloDesk, yoloAuth, yoloProject, "full 模式", yoloTemplate);
    expect((await json(yoloDesk, yoloAuth, "POST", `/api/tasks/${yoloTask}/start`, {})).status).toBe(200);
    const yoloOptions = yolo.creates[0]?.options;
    expect(yoloOptions?.toolPolicy).toBeUndefined();
    expect(yoloOptions?.mcpServers).toMatchObject({
      folio: { type: "http", url: "http://folio.test/api/agent/v1/mcp" },
    });
    expect(yoloOptions?.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
    expect(yoloOptions?.prompt).not.toContain("reject_stage");
  });

  it("lets only a stage with an earlier stage list and call reject_stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "可打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const firstListed = await rpc(desk, firstToken, "tools/list", {});
    expect(toolNames(firstListed.body)).toEqual(STAGE_TOOLS);
    const blocked = await rpc(desk, firstToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "太早", targetStageId: "stg_missing" },
    });
    expect(blocked.body.result?.isError).toBe(true);
    expect(toolJson(blocked.body).status).toBe(400);
    expect((await load(desk, auth, taskId)).stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(toolJson((await rpc(desk, firstToken, "tools/call", { name: "get_task_context", arguments: {} })).body).task?.id).toBe(taskId);

    const started = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, started.runs[0]!.id, { kind: "agent", name: "澄清 #1", stageRunId: started.runs[0]!.id }, { summary: "澄清完成" });
    await desk.bridge.drain();
    const secondToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    const listed = await rpc(desk, secondToken, "tools/list", {});
    expect(toolNames(listed.body)).toEqual([...STAGE_TOOLS, "reject_stage"]);
    const rejectTool = (listed.body.result?.tools ?? []).find((tool) => tool.name === "reject_stage");
    expect(rejectTool?.description).not.toContain("仅 admin");
    expect(rejectTool?.inputSchema?.type).toBe("object");
    expect(rejectTool?.inputSchema).not.toHaveProperty("oneOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("anyOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("allOf");
    expect(rejectTool?.inputSchema).not.toHaveProperty("not");
    expect(rejectTool?.inputSchema?.required).toEqual(["reason"]);

    const current = await load(desk, auth, taskId);
    const earlierId = current.stages[0]!.id;
    const currentId = current.stages[1]!.id;
    const missingTarget = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "没写目标" },
    });
    expect(toolJson(missingTarget.body).status).toBe(400);
    const currentTarget = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "打回自己", targetStageId: currentId },
    });
    expect(toolJson(currentTarget.body).status).toBe(400);
    expect((await load(desk, auth, taskId)).stages.map((item) => item.status)).toEqual(["delivered", "active"]);
    expect(toolJson((await rpc(desk, secondToken, "tools/call", { name: "get_task_context", arguments: {} })).body).task?.id).toBe(taskId);

    const rejected = await rpc(desk, secondToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "口径不对", targetStageId: earlierId },
    });
    expect(rejected.body.result?.isError).not.toBe(true);
    expect(session.creates).toHaveLength(3);
    const redo = await rpc(desk, session.creates[2]!.options.env!.FOLIO_TOKEN!, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
    expect(toolJson(redo.body)).toMatchObject({ rejection: { reason: "口径不对" } });
    expect(session.creates[2]?.options.prompt).not.toContain("reject_stage");
    expect(preapprovedTools(session.creates[2]?.options.toolPolicy)).toEqual(STAGE_TOOLS);
    const after = await load(desk, auth, taskId);
    expect(after.stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(after.activity.some((item) => item.body.includes("打回到澄清：口径不对"))).toBe(true);
    const revoked = await rpc(desk, secondToken, "tools/call", { name: "get_task_context", arguments: {} });
    expect(revoked.status).toBe(401);

    const admin = await issue(desk, auth, "管家");
    const adminTools = (await rpc(desk, admin, "tools/list", {})).body.result?.tools ?? [];
    expect(adminTools.find((tool) => tool.name === "reject_stage")?.description).toContain("仅 admin");
    expect(adminTools.find((tool) => tool.name === "reset_reject_count")?.inputSchema?.required).toEqual(["taskId"]);
  });

  it("does not touch a running agent when the switch flips, and the next spawn follows the new value", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "切换中", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
      stage("复查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "跑着关掉", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(firstToken).toMatch(/^folio_run_/);
    const before = calls(session);

    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    expect(calls(session)).toEqual(before);
    expect(session.state.status).toBe("connected");
    const still = await rpc(desk, firstToken, "tools/call", { name: "get_task_context", arguments: {} });
    expect(still.body.result?.isError).not.toBe(true);
    expect(toolJson(still.body).task?.id).toBe(taskId);
    const tokenRow = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(firstToken)) as { revoked_at: string | null };
    expect(tokenRow.revoked_at).toBeNull();

    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "写到一半" });
    await until(() => session.creates.length === 2);
    assertNotInjected(session.creates[1]?.options, "跑着关掉", "开发角色");
    const admin = await issue(desk, auth, "未注入交接检验");
    const read = await rpc(desk, admin, "tools/call", { name: "get_task_context", arguments: { taskId, mode: "stage" } });
    expect(toolJson(read.body)).toMatchObject({ handoff: { reason: expect.stringContaining("429") } });

    const same = new FakeSession();
    same.holdWaits = true;
    const sameDesk = await boot(same);
    const sameAuth = await login(sameDesk.app, sameDesk.passphrase);
    const sameConnection = await connect(sameDesk, sameAuth);
    const sameProject = await makeProject(sameDesk, sameAuth, "原地切换", sameConnection);
    const sameTemplate = await makeTemplate(sameDesk, sameAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const sameTask = await makeTask(sameDesk, sameAuth, sameProject, "续跑文案", sameTemplate);
    expect((await json(sameDesk, sameAuth, "POST", `/api/tasks/${sameTask}/start`, {})).status).toBe(200);
    expect((await json(sameDesk, sameAuth, "PATCH", `/api/connections/${sameConnection}`, { injectFolioMcp: false })).status).toBe(200);
    same.releaseWait({ status: "error", error: "HTTP 429 rate limit", lastMessage: "中断" });
    await until(() => same.sends.length === 1);
    expect(same.creates).toHaveLength(1);
    expect(same.sends[0]?.text).toContain("Resume from where you left off and complete this stage.");
    expect(same.sends[0]?.text).not.toContain("deliver_stage");
  });

  it("rebuilds a lost start on the original host after the project default host changes", async () => {
    const hostA = new FakeSession();
    const hostB = new FakeSession();
    hostA.holdWaits = true;
    hostB.holdWaits = true;
    const desk = await boot(hostA, (config) => (config.url.includes("6768") ? hostB : hostA));
    const auth = await login(desk.app, desk.passphrase);
    const connectionA = await connect(desk, auth, "ws://127.0.0.1:6767/ws", "甲");
    const connectionB = await connect(desk, auth, "ws://127.0.0.1:6768/ws", "乙");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionA}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "原宿主", connectionA);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "对账重建", templateId);
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.connection_id).toBeNull();
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(hostA.creates).toHaveLength(1);
    expect(hostB.creates).toHaveLength(0);
    assertNotInjected(hostA.creates[0]?.options, "对账重建", "开发角色");
    const first = desk.store.runs.listStageRuns(taskId)[0]!;
    const reason = "恢复后的替代运行仍绑定原打回。".repeat(50);
    await desk.engine.rejectStage(taskId, first.task_stage_id, { kind: "human", name: "验收" }, { reason, expectedRunId: first.id });
    const original = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect(original?.connection_id).toBe(connectionA);
    await desk.engine.close();
    desk.store.auth.revokeRunTokens(original?.id ?? "", new Date().toISOString());
    desk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(original?.id);
    expect((await json(desk, auth, "PATCH", `/api/projects/${project}`, { defaultConnectionId: connectionB })).status).toBe(200);
    expect(desk.store.tasks.getProject(project)?.default_connection_id).toBe(connectionB);

    const rebuildA = new FakeSession();
    const rebuildB = new FakeSession();
    rebuildA.holdWaits = true;
    rebuildB.holdWaits = true;
    const bridge = new PaseoBridge(desk.store, desk.secrets, (config) => (config.url.includes("6768") ? rebuildB : rebuildA));
    const engine = new WorkflowEngine(desk.store, bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await bridge.watch(connectionA);
      await bridge.watch(connectionB);
      await engine.start();
      expect(rebuildB.creates).toHaveLength(0);
      expect(rebuildA.creates).toHaveLength(1);
      assertNotInjected(rebuildA.creates[0]?.options, "对账重建", "开发角色");
      const runs = desk.store.runs.listStageRuns(taskId);
      expect(runs.find((run) => run.id === original?.id)?.status).toBe("canceled");
      const revived = runs.find((run) => run.status === "running");
      expect(revived?.connection_id).toBe(connectionA);
      expect(revived?.id).not.toBe(original?.id);
      const admin = await issue(desk, auth, "重建首读");
      const read = await rpc(desk, admin, "tools/call", { name: "get_task_context", arguments: { mode: "stage", taskId } });
      expect(toolJson(read.body)).toMatchObject({ currentRun: { id: revived?.id }, rejection: { reason, sourceRunId: first.id } });
    } finally {
      await engine.close();
      await bridge.shutdown();
    }
  });

  it("does not ask an uninjected session to deliver after the host is turned on", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const project = await makeProject(desk, auth, "先关后开", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "无 MCP 续跑", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.labels?.["folio.mcp"]).toBeUndefined();
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: true })).status).toBe(200);
    session.releaseWait({ status: "error", error: "HTTP 429 限流 Bearer desk_fixture_secret", lastMessage: "上一段 output folio_run_fixture_secret" });
    await until(() => session.sends.length === 1);
    expect(session.creates).toHaveLength(1);
    expect(session.switches).toHaveLength(1);
    expect(session.sends[0]?.id).toBe(session.creates[0]?.agentId);
    expect(session.sends[0]?.text).toMatch(/quota or rate limits: HTTP 429 限流 Bearer \[REDACTED\]/);
    expect(session.sends[0]?.text).toContain("Output before the interruption:\n上一段 output [REDACTED]");
    expect(session.sends[0]?.text).toContain("Resume from where you left off and complete this stage.");
    expect(session.sends[0]?.text).not.toMatch(/deliver_stage|fixture_secret/);

    const injected = new FakeSession();
    injected.holdWaits = true;
    const injectedDesk = await boot(injected);
    const injectedAuth = await login(injectedDesk.app, injectedDesk.passphrase);
    const injectedConnection = await connect(injectedDesk, injectedAuth);
    const injectedProject = await makeProject(injectedDesk, injectedAuth, "一直开着", injectedConnection);
    const injectedTemplate = await makeTemplate(injectedDesk, injectedAuth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]),
    ]);
    const injectedTask = await makeTask(injectedDesk, injectedAuth, injectedProject, "有 MCP 续跑", injectedTemplate);
    expect((await json(injectedDesk, injectedAuth, "POST", `/api/tasks/${injectedTask}/start`, {})).status).toBe(200);
    expect(injected.creates[0]?.options.labels?.["folio.mcp"]).toBe("1");
    injected.releaseWait({ status: "error", error: "HTTP 429 rate limit", lastMessage: "中断" });
    await until(() => injected.sends.length === 1);
    expect(injected.creates).toHaveLength(1);
    expect(injected.sends[0]?.id).toBe(injected.creates[0]?.agentId);
    expect(injected.sends[0]?.text).toMatch(/complete this stage and call deliver_stage/);
  });

  it("lists object tool schemas and rejects the removed upload tool", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "目录", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "校验附件", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const admin = await issue(desk, auth, "目录管家");

    for (const token of [runToken, admin]) {
      const listed = await rpc(desk, token, "tools/list", {});
      const tools = listed.body.result?.tools ?? [];
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.inputSchema?.type).toBe("object");
        expect(tool.inputSchema).not.toHaveProperty("oneOf");
        expect(tool.inputSchema).not.toHaveProperty("anyOf");
        expect(tool.inputSchema).not.toHaveProperty("allOf");
        expect(tool.inputSchema).not.toHaveProperty("not");
      }
    }
    for (const tool of cliTools) {
      const schema = tool.inputSchema as { type?: string };
      expect(schema.type).toBe("object");
      expect(schema).not.toHaveProperty("oneOf");
      expect(schema).not.toHaveProperty("anyOf");
      expect(schema).not.toHaveProperty("allOf");
      expect(schema).not.toHaveProperty("not");
    }

    const before = desk.store.collaboration.listAttachments(taskId).length;
    for (const token of [runToken, admin]) {
      const names = toolNames((await rpc(desk, token, "tools/list", {})).body);
      expect(names).not.toContain("upload_attachment");
    }
    expect(cliTools.map((tool) => tool.name)).not.toContain("upload_attachment");
    const failed = await rpc(desk, runToken, "tools/call", {
      name: "upload_attachment",
      arguments: { filename: "both.txt", contentText: "hello", contentBase64: Buffer.from("hello").toString("base64") },
    });
    expect(failed.body.error?.code).toBe(-32602);
    expect(failed.body.error?.message).toBe("Unknown tool: upload_attachment");
    expect(desk.store.collaboration.listAttachments(taskId)).toHaveLength(before);
  });

  it.each([true, false])("states in mode=stage whether this run injected Folio MCP (inject: %s)", async (inject) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connection}`, { injectFolioMcp: inject })).status).toBe(200);
    const project = await makeProject(desk, auth, "注入口径", connection);
    const template = await makeTemplate(desk, auth, [
      stage("定稿", "agent", 0, ["omp/viate/grok-4.7"]),
      { ...stage("实现", "agent", 1, ["omp/viate/grok-4.7"]), defaultRejectPosition: 0, allowAgentEditTask: true },
    ]);
    const taskId = await makeTask(desk, auth, project, "口径任务", template);
    const admin = await issue(desk, auth, "口径管理员");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    const readStage = async (bearer: string, language: string) => {
      const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, {
        headers: { authorization: `Bearer ${bearer}`, "x-folio-language": language },
      });
      expect(response.status).toBe(200);
      const mcp = await rpc(desk, bearer, "tools/call", {
        name: "get_task_context",
        arguments: bearer === admin ? { taskId, mode: "stage" } : { mode: "stage" },
      }, language);
      expect(mcp.status).toBe(200);
      expect(mcp.body.result?.isError).not.toBe(true);
      return { rest: await response.json(), mcp: toolJson(mcp.body) };
    };
    const sameOnEveryPath = async (token: string | undefined) => {
      let baseline: unknown;
      for (const bearer of token ? [token, admin] : [admin]) {
        for (const language of ["zh-CN", "en"]) {
          const { rest, mcp } = await readStage(bearer, language);
          baseline ??= rest;
          expect(withoutActionList(rest)).toEqual(withoutActionList(baseline));
          expect(withoutActionList(mcp)).toEqual(withoutActionList(baseline));
        }
      }
      return baseline as {
        currentStage: { allowAgentEditTask: boolean; name: string };
        rules: {
          folioMcpInjected: boolean;
          canEditTask: boolean;
          editableFields: string[];
          editGuidance: string | null;
          deliveryGuidance: string;
          rejectGuidance: string;
          rejectLimitGuidance: string | null;
          modeGuidance: string;
          evidenceGuidance?: string;
          canReject: boolean;
        };
        readMore: { attachments: string; evidences?: string };
      };
    };

    const opened = await sameOnEveryPath(session.creates.at(-1)?.options.env?.FOLIO_TOKEN);
    expect(opened.rules.folioMcpInjected).toBe(inject);
    expect(opened.rules.modeGuidance).toMatch(MODE_LINE);
    expect(opened.currentStage).toMatchObject({ name: "定稿", allowAgentEditTask: false });
    expect(opened.rules).toMatchObject({ canEditTask: false, canReject: false, editableFields: [], editGuidance: null, rejectLimitGuidance: null });
    if (inject) {
      expect(opened.rules.deliveryGuidance).toMatch(/deliver_stage.*delivery summary.*stageRunId.*open.*authorization/i);
      expect(opened.rules.rejectGuidance).toContain("no earlier stage");
      expect(opened.rules.rejectGuidance).toMatch(/stage token/i);
      expect(opened.rules.evidenceGuidance).toContain("add_evidence");
      expect(opened.readMore.evidences).toContain("mode=full");
    } else {
      expect(opened.rules.deliveryGuidance).toMatch(/writing a delivery summary.*does not deliver this stage or advance the workflow/i);
      expect(opened.rules.deliveryGuidance).toMatch(/did not inject Folio MCP or a stage token/i);
      expect(opened.rules.deliveryGuidance).toMatch(/call deliver_stage explicitly with the current taskId and stageRunId/i);
      expect(opened.rules.deliveryGuidance).toMatch(/pre-authorized Folio entry already configured on this host.*configured MCP CLI.*add comments/i);
      expect(opened.rules.deliveryGuidance).toMatch(/never read site credentials.*borrow a human browser.*session cookie.*sign in as a human.*issue a temporary admin token/i);
      expect(opened.rules.deliveryGuidance).toMatch(/do not claim this stage was delivered/i);
      expect(opened.rules.rejectGuidance).toMatch(/no earlier stage/i);
      expect(opened.rules.rejectGuidance).not.toMatch(/stage token/i);
      expect(opened.rules.evidenceGuidance).toBeUndefined();
      expect(opened.readMore.evidences).toBeUndefined();
      expect(opened.readMore.attachments).toContain("FOLIO_CONFIG_PATH");
      expect(opened.readMore.attachments).toContain("~/.config/folio/config.json");
      expect(opened.readMore.attachments).toMatch(/never read site credentials.*issue a temporary admin token/i);
      expect(JSON.stringify(session.creates.at(-1)?.options)).not.toMatch(/FOLIO_BASE_URL|FOLIO_TOKEN|folio_run_|mcpServers|toolPolicy/);
    }
    expect([opened.rules.modeGuidance, opened.rules.deliveryGuidance, opened.rules.rejectGuidance, opened.rules.editGuidance, opened.readMore.attachments].join("\n")).not.toMatch(/\p{Script=Han}/u);
    expect([opened.rules.deliveryGuidance, opened.rules.rejectGuidance, opened.readMore.attachments].join("\n")).not.toContain("mcp-cli");

    const runId = session.creates.at(-1)!.options.env!.FOLIO_STAGE_RUN_ID!;
    await desk.engine.deliverStage(taskId, runId, { kind: "human", name: "验收人" }, { summary: "交给实现" });
    await desk.bridge.drain();
    const row = desk.store.tasks.getTask(taskId)!;
    desk.store.tasks.updateTask(taskId, { auto_reject_count: row.max_rejects, updated_at: row.updated_at });
    const editable = await sameOnEveryPath(session.creates.at(-1)?.options.env?.FOLIO_TOKEN);
    expect(editable.rules.folioMcpInjected).toBe(inject);
    expect(editable.currentStage).toMatchObject({ name: "实现", allowAgentEditTask: true });
    expect(editable.rules.canReject).toBe(true);
    const english = [
      editable.rules.modeGuidance,
      editable.rules.deliveryGuidance,
      editable.rules.rejectGuidance.replaceAll("定稿", ""),
      editable.rules.editGuidance,
      editable.rules.rejectLimitGuidance,
    ].join("\n");
    expect(english).not.toMatch(/\p{Script=Han}/u);
    if (inject) {
      expect(editable.rules.canEditTask).toBe(true);
      expect(editable.rules.editableFields).toEqual(["title", "description", "acceptanceCriteria"]);
      expect(editable.rules.editGuidance).toMatch(/Use the current stage token to call update_task and edit the task requirements\. A reason is required and changes are recorded automatically\./);
      expect(editable.rules.deliveryGuidance).toMatch(/deliver_stage.*delivery summary.*stageRunId.*open.*authorization/i);
      expect(editable.rules.rejectGuidance).toMatch(/With a stage token, call reject_stage with a reason.*earlier stage.*定稿.*hard limit.*stageId.*expectedRunId/);
      expect(editable.rules.rejectLimitGuidance).toContain("Prefer using reject_stage");
      expect(editable.rules.rejectLimitGuidance).toContain("Then stop without calling deliver_stage.");
    } else {
      expect(editable.rules.canEditTask).toBe(false);
      expect(editable.rules.editableFields).toEqual([]);
      expect(editable.rules.editGuidance).toMatch(/did not inject a stage token/i);
      expect(editable.rules.editGuidance).toMatch(/cannot call update_task/i);
      expect(editable.rules.editGuidance).not.toMatch(/Use the current stage token/);
      expect(editable.rules.deliveryGuidance).toMatch(/writing a delivery summary.*does not deliver this stage or advance the workflow/i);
      expect(editable.rules.rejectGuidance).toMatch(/did not inject a stage token/i);
      expect(editable.rules.rejectGuidance).toMatch(/stageId, targetStageId, expectedRunId, and a reason/);
      expect(editable.rules.rejectGuidance).toMatch(/pre-authorized Folio entry already configured on this host.*configured MCP CLI/i);
      expect(editable.rules.rejectGuidance).toMatch(/never read site credentials.*borrow a human browser.*session cookie.*sign in as a human.*issue a temporary admin token/i);
      expect(editable.rules.rejectGuidance).toMatch(/stop and leave the blocker for a human to handle in Folio/i);
      expect(editable.rules.rejectGuidance).not.toMatch(/With a stage token/);
      expect(editable.rules.rejectLimitGuidance).toContain("Ask a human to confirm the upstream decision rather than guessing.");
      expect(editable.rules.rejectLimitGuidance).toContain("Then stop without delivering this stage.");
      expect(editable.rules.rejectLimitGuidance).not.toContain("Prefer using reject_stage");
      expect(JSON.stringify(session.creates.at(-1)?.options)).not.toMatch(/FOLIO_BASE_URL|FOLIO_TOKEN|folio_run_|mcpServers|toolPolicy/);
    }
  });
});

function assertStartupPrompt(prompt: string | undefined, taskId: string | undefined, title: string, promptTemplate: string, inject = true): void {
  expect(taskId).toBeTruthy();
  expect(prompt).toBe(expectedStartupPrompt(taskId ?? "", title, promptTemplate, inject));
}

function assertNotInjected(
  options: { prompt?: string; env?: Record<string, string>; mcpServers?: unknown; toolPolicy?: unknown } | undefined,
  title: string,
  promptTemplate: string,
): void {
  expect(options?.mcpServers).toBeUndefined();
  expect(options?.toolPolicy).toBeUndefined();
  expect(options?.env?.FOLIO_TOKEN).toBeUndefined();
  expect(options?.env).toMatchObject({
    FOLIO_TASK_ID: expect.any(String),
    FOLIO_STAGE_RUN_ID: expect.any(String),
  });
  expect(Object.keys(options?.env ?? {}).sort()).toEqual(["FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
  const packed = JSON.stringify(options);
  expect(packed).not.toMatch(/FOLIO_BASE_URL|FOLIO_TOKEN|folio_run_|mcpServers|toolPolicy/);
  expect(options?.prompt).toBe(expectedStartupPrompt(options?.env?.FOLIO_TASK_ID ?? "", title, promptTemplate, false));
  expect(options?.prompt?.split("\n").filter((_, index) => index !== 1).join("\n")).not.toContain("add_evidence");
}

function assertInjected(
  options: {
    prompt?: string;
    env?: Record<string, string>;
    mcpServers?: { folio?: { type?: string; url?: string; headers?: { Authorization?: string } } };
    toolPolicy?: unknown;
  } | undefined,
  tools: string[],
  title: string,
  promptTemplate: string,
): void {
  expect(options?.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
  expect(options?.env).toMatchObject({
    FOLIO_BASE_URL: "http://folio.test",
    FOLIO_TASK_ID: expect.any(String),
    FOLIO_STAGE_RUN_ID: expect.any(String),
  });
  expect(options?.mcpServers?.folio).toMatchObject({
    type: "http",
    url: "http://folio.test/api/agent/v1/mcp",
    headers: { Authorization: `Bearer ${options?.env?.FOLIO_TOKEN}` },
  });
  expect(preapprovedTools(options?.toolPolicy)).toEqual(tools);
  assertStartupPrompt(options?.prompt, options?.env?.FOLIO_TASK_ID, title, promptTemplate);
}

function preapprovedTools(policy: unknown): string[] {
  if (!policy || typeof policy !== "object" || !("preapproved" in policy) || !Array.isArray(policy.preapproved)) return [];
  return policy.preapproved.flatMap((item) => {
    if (!item || typeof item !== "object" || !("tool" in item) || typeof item.tool !== "string") return [];
    return [item.tool];
  });
}

function calls(session: FakeSession): { creates: number; sends: number; switches: number; lists: number } {
  return {
    creates: session.creates.length,
    sends: session.sends.length,
    switches: session.switches.length,
    lists: session.listCalls,
  };
}

async function boot(
  session: FakeSession,
  opener?: (config: OpenConfig) => FakeSession,
): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-inject-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: opener ?? (() => session), waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  url = "ws://127.0.0.1:6767/ws",
  name = "本机",
  password?: string,
): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name, url, password });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string; injectFolioMcp?: boolean } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

type StageDraft = {
  name: string;
  kind: "agent" | "human_only";
  position: number;
  promptTemplate: string;
  modelCandidates: Array<{ provider: string; modeId: string | null; thinkingOptionId: null }>;
  autoAdvance: boolean;
  isolateWorkspace: boolean;
  defaultRejectPosition?: number;
  allowAgentEditTask?: boolean;
};

function stage(
  name: string,
  kind: "agent" | "human_only",
  position: number,
  providers: string[],
  modeId: string | null = null,
): StageDraft {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: StageDraft[],
  rejectLimitPrompt = "",
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    stages,
    rejectLimitPrompt,
    catalogConnectionId: catalogConnectionFor(desk.store),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "把功能做完",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function issue(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
): Promise<string> {
  const token = await json(desk, auth, "POST", "/api/tokens", { name });
  expect(token.status).toBe(201);
  return ((await token.json()) as { secret: string }).secret;
}

async function upload(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new TextEncoder().encode("notes")], "notes.txt", { type: "text/plain" }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, { method: "POST", headers, body: form });
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{ id: string; status: string }>;
    activity: Array<{ body: string }>;
  }>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

function holdClose(session: FakeSession): { entered: Promise<void>; release: () => void } {
  const original = session.close.bind(session);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  session.close = async () => {
    entered();
    await gate;
    return original();
  };
  return { entered: ready, release };
}

function holdJson(value: unknown): { stream: ReadableStream<Uint8Array>; started: Promise<void>; release: () => void } {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let release!: () => void;
  let mark!: () => void;
  const started = new Promise<void>((resolve) => {
    mark = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent) return;
      mark();
      await opened;
      sent = true;
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return { stream, started, release };
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown, language?: string) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(language ? { "x-folio-language": language } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json() as {
    result?: {
      isError?: boolean;
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
      content?: Array<{ text?: string }>;
    };
    error?: { code?: number; message?: string };
  };
  return { status: response.status, body };
}

function toolJson(body: { result?: { content?: Array<{ text?: string }> } }): { task?: { id?: string }; status?: number } {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as { task?: { id?: string }; status?: number };
}

function toolNames(body: { result?: { tools?: Array<{ name: string }> } }): string[] {
  return (body.result?.tools ?? []).map((tool) => tool.name);
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage parking is a real async turn, not a timer. Polling the observable state matches the other workflow tests.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
