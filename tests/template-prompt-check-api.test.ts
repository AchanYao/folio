import { afterEach, describe, expect, it } from "vitest";
import type { TemplatePromptCheck } from "../shared/template-prompt-lint.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

type Desk = OpenedFolio & { root: string; passphrase: string; auth: { cookie: string; csrf: string } };
const opened: Desk[] = [];

afterEach(async () => {
  while (opened.length) {
    const desk = opened.pop();
    if (!desk) break;
    await desk.close();
    await cleanup(desk.root);
  }
});

const SHARED_BLOCK = "请在修改前先确认仓库规范文档、基线分支与定向测试范围，不要引入无关的重构或未确认的新依赖项。";
const LONG_PROMPT = "x".repeat(3005);

async function makeDesk(): Promise<Desk> {
  const started = await boot();
  const auth = await login(started.app, started.passphrase);
  const desk = { ...started, auth };
  opened.push(desk);
  return desk;
}

async function humanJson(desk: Desk, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(desk.auth, {
      method,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }),
  );
}

async function issueAdminToken(desk: Desk, name = "template-admin"): Promise<string> {
  const res = await humanJson(desk, "POST", "/api/tokens", { name });
  expect(res.status).toBe(201);
  const json = (await res.json()) as { secret: string };
  return json.secret;
}

async function mcpRpc<T = unknown>(desk: Desk, token: string, method: string, params: Record<string, unknown>) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  const body = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

function parseToolPayload<T>(rpcResult: { content: { type: string; text: string }[]; isError?: boolean } | undefined): T {
  expect(rpcResult?.isError).not.toBe(true);
  const text = rpcResult?.content[0]?.text ?? "";
  return JSON.parse(text) as T;
}

describe("template promptCheck API and MCP integration", () => {
  it("returns consistent non-blocking promptCheck across human REST, admin REST, and MCP writes without mutating prompts", async () => {
    const desk = await makeDesk();
    const adminToken = await issueAdminToken(desk);

    // 1. Seed baseline template via human REST (clean template).
    const baseRes = await humanJson(desk, "POST", "/api/templates", {
      name: "Base Template",
      stages: [
        { name: "Plan", kind: "human_only", promptTemplate: `- ${SHARED_BLOCK}` },
      ],
    });
    expect(baseRes.status).toBe(201);
    const baseBody = (await baseRes.json()) as { template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck };
    expect(baseBody.promptCheck.thresholds).toEqual({ minSegmentChars: 40, maxStagePromptChars: 3000 });
    expect(baseBody.promptCheck.summary.hasIssues).toBe(false);
    expect(baseBody.promptCheck.summary.totalIssues).toBe(0);
    expect(baseBody.template.stages[0]?.promptTemplate).toBe(`- ${SHARED_BLOCK}`);

    const duplicateAndLongPrompt = `- ${SHARED_BLOCK}\n\n- ${SHARED_BLOCK}\n\n${LONG_PROMPT}`;
    const expectedStages = [
      { name: "Impl", kind: "human_only", promptTemplate: duplicateAndLongPrompt },
    ];

    // 2. Human REST create returns non-blocking promptCheck covering intra, cross, and long stage.
    const humanCreate = await humanJson(desk, "POST", "/api/templates", {
      name: "Human Created",
      stages: expectedStages,
    });
    expect(humanCreate.status).toBe(201);
    const humanCreateBody = (await humanCreate.json()) as { template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck };
    expect(humanCreateBody.template.stages[0]?.promptTemplate).toBe(duplicateAndLongPrompt);
    expect(humanCreateBody.promptCheck.summary).toEqual({
      hasIssues: true,
      intraDuplicateCount: 1,
      crossDuplicateCount: 1,
      longStageCount: 1,
      totalIssues: 3,
    });
    expect(humanCreateBody.promptCheck.longStages[0]?.charCount).toBe(duplicateAndLongPrompt.trim().length);
    expect(humanCreateBody.promptCheck.crossTemplateDuplicates[0]?.templateCount).toBe(2);
    expect(humanCreateBody.promptCheck.crossTemplateDuplicates[0]?.matches[0]).toMatchObject({
      templateId: baseBody.template.id,
      templateName: "Base Template",
    });

    // 3. Human REST patch returns matching promptCheck.
    const humanPatch = await humanJson(desk, "PATCH", `/api/templates/${humanCreateBody.template.id}`, {
      name: "Human Updated",
    });
    expect(humanPatch.status).toBe(200);
    const humanPatchBody = (await humanPatch.json()) as { template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck };
    expect(humanPatchBody.promptCheck).toEqual(humanCreateBody.promptCheck);

    // 4. Admin REST create & patch return matching promptCheck.
    const adminCreate = await desk.app.request("http://localhost/api/agent/v1/templates", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin Created", stages: expectedStages }),
    });
    expect(adminCreate.status).toBe(201);
    const adminCreateBody = (await adminCreate.json()) as { template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck };
    expect(adminCreateBody.template.stages[0]?.promptTemplate).toBe(duplicateAndLongPrompt);
    expect(adminCreateBody.promptCheck.summary).toEqual({
      hasIssues: true,
      intraDuplicateCount: 1,
      crossDuplicateCount: 2,
      longStageCount: 1,
      totalIssues: 4,
    });

    const adminPatch = await desk.app.request(`http://localhost/api/agent/v1/templates/${adminCreateBody.template.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin Updated", version: adminCreateBody.template.version }),
    });
    expect(adminPatch.status).toBe(200);
    const adminPatchBody = (await adminPatch.json()) as { template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck };
    expect(adminPatchBody.promptCheck).toEqual(adminCreateBody.promptCheck);

    // 5. MCP create_template and update_template (migrateTasks: false & default true).
    const listed = await mcpRpc<{ tools: { name: string; description: string }[] }>(desk, adminToken, "tools/list", {});
    const createTool = listed.body.result?.tools.find((tool) => tool.name === "create_template");
    const updateTool = listed.body.result?.tools.find((tool) => tool.name === "update_template");
    expect(createTool?.description).toContain("promptCheck");
    expect(updateTool?.description).toContain("promptCheck");
    expect(updateTool?.description).toMatch(/pass false to update only the template/);

    const mcpCreate = await mcpRpc<{ content: { type: string; text: string }[] }>(desk, adminToken, "tools/call", {
      name: "create_template",
      arguments: { name: "MCP Created", stages: expectedStages },
    });
    const mcpCreateBody = parseToolPayload<{ template: WorkflowTemplateDto; promptCheck: TemplatePromptCheck }>(mcpCreate.body.result);
    expect(mcpCreateBody.template.stages[0]?.promptTemplate).toBe(duplicateAndLongPrompt);
    expect(mcpCreateBody.promptCheck.summary.hasIssues).toBe(true);
    expect(mcpCreateBody.promptCheck.summary.crossDuplicateCount).toBe(2);
    expect(mcpCreateBody.promptCheck.summary.totalIssues).toBe(4);
    // templateCount includes this template itself: LONG_PROMPT (self+2=3), SHARED_BLOCK (self+3=4).
    expect(mcpCreateBody.promptCheck.crossTemplateDuplicates.map((item) => item.templateCount).sort()).toEqual([3, 4]);

    const mcpUpdateNoMigrate = await mcpRpc<{ content: { type: string; text: string }[] }>(desk, adminToken, "tools/call", {
      name: "update_template",
      arguments: { id: mcpCreateBody.template.id, name: "MCP Keep Only", migrateTasks: false },
    });
    const noMigrateBody = parseToolPayload<Record<string, unknown>>(mcpUpdateNoMigrate.body.result);
    expect(noMigrateBody).toHaveProperty("promptCheck");
    expect(noMigrateBody).not.toHaveProperty("migration");

    const mcpUpdateMigrate = await mcpRpc<{ content: { type: string; text: string }[] }>(desk, adminToken, "tools/call", {
      name: "update_template",
      arguments: { id: mcpCreateBody.template.id, name: "MCP Migrated" },
    });
    const migratedBody = parseToolPayload<Record<string, unknown>>(mcpUpdateMigrate.body.result);
    expect(migratedBody).toHaveProperty("promptCheck");
    expect(migratedBody).toHaveProperty("migration");
  });

  it("denies template writes and hides template write tools from folio_run_ stage tokens", async () => {
    const desk = await makeDesk();
    const tplRes = await humanJson(desk, "POST", "/api/templates", {
      name: "Run Auth Template",
      stages: [{ name: "Review", kind: "human_only", promptTemplate: "short" }],
    });
    expect(tplRes.status).toBe(201);
    const tpl = ((await tplRes.json()) as { template: WorkflowTemplateDto }).template;
    const projectRes = await humanJson(desk, "POST", "/api/projects", { name: "Auth Project" });
    expect(projectRes.status).toBe(201);
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;
    const taskRes = await humanJson(desk, "POST", "/api/tasks", { title: "Auth Task", projectId });
    expect(taskRes.status).toBe(201);
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;

    const startRes = await humanJson(desk, "POST", `/api/tasks/${taskId}/start`, { templateId: tpl.id });
    expect(startRes.status).toBe(200);
    const currentRunId = desk.store.tasks.getTask(taskId)?.current_run_id;
    expect(currentRunId).toBeTruthy();
    const runToken = bindRunToken(desk.store, currentRunId!);

    const restCreate = await desk.app.request("http://localhost/api/agent/v1/templates", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Nope", stages: [{ name: "S", kind: "human_only" }] }),
    });
    expect(restCreate.status).toBe(403);

    const restPatch = await desk.app.request(`http://localhost/api/agent/v1/templates/${tpl.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Nope Patch" }),
    });
    expect(restPatch.status).toBe(403);

    const listed = await mcpRpc<{ tools: { name: string }[] }>(desk, runToken, "tools/list", {});
    const toolNames = (listed.body.result?.tools ?? []).map((tool) => tool.name);
    expect(toolNames).not.toContain("create_template");
    expect(toolNames).not.toContain("update_template");
  });
});
