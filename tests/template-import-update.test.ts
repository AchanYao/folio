import { afterEach, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, login, withStoredVersion } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const stage = (name: string, prompt: string) => ({
  position: name === "验收" ? 1 : 0,
  name,
  kind: "human_only",
  promptTemplate: prompt,
  defaultRejectPosition: null,
  allowAgentEditTask: false,
});

it("keeps stage ids and the setup-proposal flag when a portable import is saved, and still offers migration", async () => {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const send = (path: string, method: string, body?: unknown) => {
    const payload = typeof body === "string" ? body : withStoredVersion(desk.store, method, `/api${path}`, body);
    return desk.app.request(`http://localhost/api${path}`, authed(auth, {
      method,
      body: payload === undefined ? undefined : typeof payload === "string" ? payload : JSON.stringify(payload),
    }));
  };
  const connection = await (await send("/connections", "POST", { name: "目录", url: "ws://127.0.0.1:9/ws" })).json() as { connection: { id: string } };
  const created = await (await send("/templates", "POST", {
    name: "审查用模板",
    maxRejects: 2,
    catalogConnectionId: connection.connection.id,
    stages: [stage("开发", "写"), { ...stage("验收", "看"), position: 1 }],
  })).json() as { template: { id: string; stages: Array<{ id: string; allowAgentSubmitSetupProposal: boolean }> } };
  const beforeIds = created.template.stages.map((item) => item.id);
  const project = await (await send("/projects", "POST", { name: "审查项目" })).json() as { project: { id: string } };
  const task = await (await send("/tasks", "POST", { title: "在途", projectId: project.project.id, templateId: created.template.id })).json() as { task: { id: string } };
  expect((await send(`/tasks/${task.task.id}/start`, "POST", {})).status).toBe(200);

  const yaml = await (await send(`/templates/${created.template.id}/export?format=yaml`, "POST")).text();
  const preview = await (await send(`/templates/import/preview?targetTemplateId=${created.template.id}`, "POST", yaml)).json() as { template: { name: string; stages: unknown[] } };
  const saved = await (await send(`/templates/${created.template.id}`, "PATCH", { ...preview.template, name: "审查用模板3", maxRejects: 7, auditOrigin: "import" })).json() as { template: { name: string; maxRejects: number; stages: Array<{ id: string; allowAgentSubmitSetupProposal: boolean; promptTemplate: string }> } };
  expect(saved.template.name).toBe("审查用模板3");
  expect(saved.template.maxRejects).toBe(7);
  expect(saved.template.stages.map((item) => item.id)).toEqual(beforeIds);
  const unchanged = await (await send(`/tasks/${task.task.id}/template-migration/preview`, "POST", {})).json() as { canMigrate: boolean; blockingReasons: Array<{ code: string }> };
  expect(unchanged.blockingReasons.map((item) => item.code)).not.toContain("migration_unaligned");
  expect(unchanged.blockingReasons.map((item) => item.code)).not.toContain("migration_current_stage_removed");

  const edited = yaml.replace("promptTemplate: 写", "promptTemplate: 重写后的说明").replace("name: 审查用模板", "name: 审查用模板3");
  const editedPreview = await (await send(`/templates/import/preview?targetTemplateId=${created.template.id}`, "POST", edited)).json() as { template: { stages: unknown[] } };
  expect((await send(`/templates/${created.template.id}`, "PATCH", { ...editedPreview.template, auditOrigin: "import" })).status).toBe(200);
  const plan = await (await send(`/tasks/${task.task.id}/template-migration/preview`, "POST", {})).json() as { canMigrate: boolean; blockingReasons: Array<{ code: string }>; planToken: string | null };
  expect(plan.blockingReasons.map((item) => item.code), JSON.stringify(plan.blockingReasons)).not.toContain("migration_unaligned");
  expect(plan.canMigrate).toBe(true);
  expect((await send(`/tasks/${task.task.id}/template-migration`, "POST", { planToken: plan.planToken })).status).toBe(200);
  const stages = desk.store.workflow.listTaskStages(task.task.id);
  expect(stages.find((item) => item.name === "开发")?.prompt_template).toBe("重写后的说明");

  const agent = await (await send("/templates", "POST", {
    name: "提案模板",
    catalogConnectionId: connection.connection.id,
    stages: [{ position: 0, name: "开发", kind: "agent", promptTemplate: "写", autoAdvance: false, isolateWorkspace: false, allowAgentSubmitSetupProposal: true, modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }] }],
  })).json() as { template: { id: string; stages: Array<{ id: string; allowAgentSubmitSetupProposal: boolean }> } };
  const agentYaml = await (await send(`/templates/${agent.template.id}/export?format=yaml`, "POST")).text();
  const agentPreview = await (await send(`/templates/import/preview?targetTemplateId=${agent.template.id}`, "POST", agentYaml)).json() as { template: Record<string, unknown> };
  const agentSaved = await (await send(`/templates/${agent.template.id}`, "PATCH", { ...agentPreview.template, auditOrigin: "import" })).json() as { template: { stages: Array<{ id: string; allowAgentSubmitSetupProposal: boolean }> } };
  expect(agentSaved.template.stages[0]?.id).toBe(agent.template.stages[0]?.id);
  expect(agentSaved.template.stages[0]?.allowAgentSubmitSetupProposal).toBe(true);
});
