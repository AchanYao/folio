import { afterEach, expect, it } from "vitest";
import { parseTemplateDocument, stringifyTemplateShare } from "../shared/template-yaml.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, login } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
const stage = {
  position: 0,
  name: "开发",
  kind: "agent",
  promptTemplate: "第一行\n第二行",
  defaultRejectPosition: null,
  allowAgentEditTask: false,
  allowAgentEditFutureStages: false,
  autoAdvance: false,
  isolateWorkspace: false,
  modelCandidates: [{ provider: "codex/model-a", modeId: null, thinkingOptionId: null }],
};
const portable = {
  name: "代码化模板",
  description: "说明一行\n说明二行",
  maxRejects: 4,
  rejectLimitPrompt: "看打回原因",
  archiveAgentOnStageDeliver: false,
  archiveWorkspaceOnWorkflowComplete: false,
  reuseStageAgent: false,
};

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function instance() {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const send = (path: string, init?: RequestInit) => desk.app.request(`http://localhost/api${path}`, init);
  const post = (path: string, body?: unknown, headers?: Record<string, string>) => send(path, authed(auth, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { ...desk, auth, send, post };
}

async function textOf(response: Response, status: number) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  return body;
}

it("exports versioned YAML that round-trips to the same portable template and omits host data", async () => {
  const desk = await instance();
  const host = await (await desk.post("/connections", { name: "宿主机", url: "ws://localhost:6213/private/ws", password: "fixture-relay-password" })).json() as { connection: { id: string } };
  const created = await (await desk.post("/templates", { ...portable, catalogConnectionId: host.connection.id, stages: [{ ...stage, connectionId: host.connection.id, cwd: "/secret/repo" }] })).json() as { template: { id: string } };
  const yaml = await textOf(await desk.post(`/templates/${created.template.id}/export?format=yaml`), 200);
  expect(yaml).toContain("promptTemplate: |-");
  expect(yaml).toContain("第一行\n");
  expect(yaml).toContain("第二行");
  expect(yaml).not.toContain(host.connection.id);
  expect(yaml).not.toContain("/secret/repo");
  expect(yaml).not.toContain("fixture-relay-password");
  const parsed = parseTemplateDocument(yaml) as { format: string; schemaVersion: number; template: { stages: Array<{ promptTemplate: string }> } };
  expect(parsed.format).toBe("folio.workflow-template");
  expect(parsed.schemaVersion).toBe(1);
  expect(parsed.template.stages[0]?.promptTemplate).toBe("第一行\n第二行");
  const json = await (await desk.post(`/templates/${created.template.id}/export`)).json() as { template: unknown };
  const again = parseTemplateDocument(stringifyTemplateShare(json)) as { template: unknown };
  expect(again.template).toEqual(json.template);
});

it("previews an update without writing and rejects unusable YAML without touching the template", async () => {
  const desk = await instance();
  const human = { position: 0, name: "验收", kind: "human_only", promptTemplate: "看结果", defaultRejectPosition: null, allowAgentEditTask: false, allowAgentEditFutureStages: false };
  const created = await (await desk.post("/templates", { ...portable, stages: [human] })).json() as { template: { id: string; updatedAt: string } };
  const project = await (await desk.post("/projects", { name: "受影响项目", defaultTemplateId: created.template.id })).json() as { project: { id: string } };
  const yaml = await textOf(await desk.post(`/templates/${created.template.id}/export?format=yaml`), 200);
  const next = yaml.replace("name: 代码化模板", "name: 改名模板");
  const before = desk.store.templates.getWorkflowTemplate(created.template.id);
  const preview = await (await desk.post(`/templates/import/preview?targetTemplateId=${created.template.id}`, next, { "content-type": "text/yaml" })).json() as {
    mode: string;
    diff: { policy: Array<{ field: string; before: string; after: string }> };
    impacts: { projectDefaults: Array<{ id: string }> };
    template: { name: string };
  };
  expect(preview.mode).toBe("update");
  expect(preview.diff.policy).toContainEqual({ field: "name", before: "代码化模板", after: "改名模板" });
  expect(preview.impacts.projectDefaults.map((item) => item.id)).toEqual([project.project.id]);
  expect(desk.store.templates.getWorkflowTemplate(created.template.id)).toEqual(before);
  expect(desk.store.tasks.listTasks({ projectId: project.project.id })).toEqual([]);

  const broken = await desk.post("/templates/import/preview", "format: [\n");
  expect(broken.status).toBe(400);
  const brokenBody = await broken.json() as { error: { code: string; message: string } };
  expect(brokenBody.error.code).toBe("bad_yaml");
  expect(brokenBody.error.message).toMatch(/第 \d+ 行第 \d+ 列/);
  const duplicate = await desk.post("/templates/import/preview", "format: folio.workflow-template\nformat: other\n");
  expect((await duplicate.json() as { error: { code: string } }).error.code).toBe("bad_yaml");
  const tagged = await desk.post("/templates/import/preview", "format: !!python/object/apply:os.system []\n");
  expect(tagged.status).toBe(400);
  const aliases = ["base: &base {a: 1}", ...Array.from({ length: 60 }, (_, index) => `a${index}: *base`)].join("\n");
  expect((await desk.post("/templates/import/preview", aliases)).status).toBe(400);
  const version = yaml.replace("schemaVersion: 1", "schemaVersion: 9");
  expect((await (await desk.post("/templates/import/preview", version)).json() as { error: { code: string } }).error.code).toBe("bad_template_version");
  expect((await desk.post("/templates/import/preview", `${"x".repeat(1024 * 1024 + 1)}`)).status).toBe(413);
  expect(desk.store.templates.getWorkflowTemplate(created.template.id)?.updated_at).toBe(before?.updated_at);
});

it("records create, import update, and keeps the audit readable", async () => {
  const desk = await instance();
  const created = await (await desk.post("/templates", { ...portable, stages: [{ ...stage, kind: "human_only", promptTemplate: "验收" }] })).json() as { template: { id: string } };
  const yaml = await textOf(await desk.post(`/templates/${created.template.id}/export?format=yaml`), 200);
  const preview = await (await desk.post(`/templates/import/preview?targetTemplateId=${created.template.id}`, yaml.replace("name: 代码化模板", "name: 导入名"))).json() as { template: { name: string; stages: unknown[] }; target: { version: number } };
  const patched = await desk.send(`/templates/${created.template.id}`, authed(desk.auth, {
    method: "PATCH",
    body: JSON.stringify({ name: preview.template.name, stages: preview.template.stages, auditOrigin: "import", version: preview.target.version }),
  }));
  expect(patched.status).toBe(200);
  const audits = await (await desk.send(`/templates/${created.template.id}/audits`, authed(desk.auth))).json() as { audits: Array<{ action: string; origin: string; actorName: string }> };
  expect(audits.audits.map((item) => `${item.action}:${item.origin}`)).toEqual(["workflow_template.updated:import", "workflow_template.created:human_rest"]);
  expect(audits.audits.every((item) => item.actorName.length > 0)).toBe(true);
  const run = await desk.post("/tasks", { title: "边界", projectId: (await (await desk.post("/projects", { name: "边界项目" })).json() as { project: { id: string } }).project.id, templateId: created.template.id });
  const task = await run.json() as { task: { id: string } };
  await desk.post(`/tasks/${task.task.id}/start`);
  const token = bindRunToken(desk.store, desk.store.tasks.getTask(task.task.id)!.current_run_id!);
  const denied = await desk.send(`/templates/${created.template.id}/export`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect(denied.status).toBe(403);
});
