import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, expectedReusePrompt, expectedStartupPrompt, login } from "./helpers.js";
import type { FakeSession } from "./helpers.js";

type Booted = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
type Setup = Booted & {
  auth: { cookie: string; csrf: string };
  connectionId: string;
  request: (path: string, method: string, body?: unknown) => Response | Promise<Response>;
  createTask: (title: string) => Promise<string>;
  startTask: (taskId: string) => Promise<void>;
  issue: () => Promise<string>;
};

const opened: Booted[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const FORBIDDEN_PROMPT = /MCP folio|\/api\/agent\/v1\/|deliver_stage|reject_stage|update_task|get_task_comments|get_stage_runs|add_evidence|FOLIO_TOKEN|FOLIO_BASE_URL|FOLIO_STAGE_RUN_ID|stageRunId|folio_run_|desk_|mcpServers|toolPolicy|\/api\/tokens|\/api\/auth\/login|mcp-cli|\p{Script=Han}/u;
const HAN = /\p{Script=Han}/u;
const UNINJECTED_FORBIDDEN_REQUIRED = [
  /did not inject Folio MCP or a stage token/i,
  /pre-authorized Folio entry already configured on this host \(such as a configured MCP CLI\)/i,
  /never read site credentials or passwords.*borrow a human browser or session cookie.*sign in as a human.*issue a temporary admin token/i,
];
const UNINJECTED_REUSE_REQUIRED = [
  /No Folio MCP or stage token was injected/i,
  /pre-authorized host Folio entry \(such as a configured MCP CLI\)/i,
  /explicit taskId.*get_task_context.*mode: "stage"/i,
  /never read site credentials or passwords.*borrow a human browser or session cookie.*sign in as a human.*issue a temporary admin token/i,
  /Without one, stop for a human in Folio; do not claim delivery/i,
];

type StageInput = {
  name: string;
  kind: "agent" | "human_only";
  provider?: string;
  promptTemplate?: string;
  allowAgentEditTask?: boolean;
  defaultRejectPosition?: number;
};

async function setup(inject: boolean, stages: StageInput[]): Promise<Setup> {
  const desk = await boot();
  opened.push(desk);
  const { app, store, session, bridge } = desk;
  const auth = await login(app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  session.holdWaits = true;
  await bridge.watch(connectionId);
  const request = (path: string, method: string, body?: unknown) => app.request(`http://localhost/api${path}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  if (!inject) expect((await request(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
  const { project } = await (await request("/projects", "POST", { name: "Guidance", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json() as { project: { id: string } };
  const { template } = await (await request("/templates", "POST", {
    name: "Guidance", catalogConnectionId: connectionId, reuseStageAgent: true, stages,
  })).json() as { template: { id: string } };
  const createTask = async (title: string) => {
    const { task } = await (await request("/tasks", "POST", { title, projectId: project.id, templateId: template.id })).json() as { task: { id: string } };
    bindTaskSnapshot(store, task.id, template.id);
    return task.id;
  };
  const startTask = async (taskId: string) => {
    expect((await request(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
  };
  const issue = async () => {
    const response = await request("/tokens", "POST", { name: "Guidance admin" });
    expect(response.status).toBe(201);
    return (await response.json() as { secret: string }).secret;
  };
  return { ...desk, auth, connectionId, request, createTask, startTask, issue };
}

async function stageContext(
  desk: Setup,
  token: string,
  taskId: string,
  language: string,
  transport: "REST" | "MCP",
) {
  if (transport === "REST") {
    const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, {
      headers: { authorization: `Bearer ${token}`, "x-folio-language": language },
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-folio-language": language, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task_context", arguments: { taskId, mode: "stage" } } }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  expect(body.result?.isError).not.toBe(true);
  return JSON.parse(body.result!.content![0]!.text);
}

const UNINJECTED_REQUIRED = [
  ...UNINJECTED_FORBIDDEN_REQUIRED,
  /explicit taskId.*get_task_context.*mode: "stage"/i,
];
type StageContext = {
  rules: {
    folioMcpInjected: boolean; canReject: boolean; canEditTask: boolean; editableFields: string[];
    authGuidance?: string;
    deliveryGuidance: string; rejectGuidance: string; editGuidance: string | null;
    modeGuidance?: string; futureStageGuidance?: string;
    evidenceGuidance?: string;
  };
  readMore: { attachments?: string; evidences?: string; omitted?: string };
};

function expectUninjectedAuth(guidance: string | undefined): void {
  expect(guidance).toBeTruthy();
  for (const pattern of UNINJECTED_FORBIDDEN_REQUIRED) expect(guidance).toMatch(pattern);
  expect(guidance).toContain("explicit taskId");
  expect(guidance).toContain("FOLIO_CONFIG_PATH");
  expect(guidance).toContain("~/.config/folio/config.json");
  expect(guidance).toMatch(/use only the personal config credentials already configured on this host/i);
  expect(guidance).toMatch(/if no pre-authorized Folio entry is available on this host, stop and wait for a human to handle this stage in Folio; do not claim this stage was delivered/i);
  expect(guidance).not.toContain("mcp-cli");
}

function expectUninjectedDelivery(guidance: string): void {
  expect(guidance).toMatch(/writing a delivery summary.*does not deliver this stage or advance the workflow/i);
  expect(guidance).toMatch(/call deliver_stage explicitly with the current taskId and stageRunId via a pre-authorized entry/i);
  expect(guidance).toMatch(/stop without claiming delivery/i);
  expect(guidance).not.toMatch(/never read site credentials|session cookie|temporary admin token|did not inject Folio MCP/i);
}

function expectUninjectedAttachments(guidance: string | undefined): void {
  expect(guidance).toBeTruthy();
  expect(guidance).toContain("Authorization: Bearer <token>");
  expect(guidance).toContain("GET /api/agent/v1/tasks/{taskId}/attachments/{attachmentId}");
  expect(guidance).toContain("FOLIO_CONFIG_PATH");
  expect(guidance).toContain("~/.config/folio/config.json");
  expect(guidance).toContain("rules.authGuidance");
  expect(guidance).not.toMatch(/never read site credentials|session cookie|temporary admin token/i);
  expect(guidance).not.toContain("mcp-cli");
}

describe("uninjected stage guidance", () => {
  it.each([true, false])("keeps startup env and prompt consistent with injection (inject: %s)", async (inject) => {
    const desk = await setup(inject, [{ name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "" }]);
    const taskId = await desk.createTask("Uninjected startup");
    await desk.startTask(taskId);
    const options = desk.session.creates[0]!.options;
    expect(options.prompt).toBe(expectedStartupPrompt(taskId, "Uninjected startup", "", inject));
    expect(options.prompt?.split("\n")).toHaveLength(4);
    if (inject) {
      expect(Object.keys(options.env ?? {}).sort()).toEqual(["FOLIO_BASE_URL", "FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID", "FOLIO_TOKEN"]);
      expect(options.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
      expect(options.prompt).not.toMatch(/did not inject Folio MCP or a stage token/i);
      return;
    }
    expect(Object.keys(options.env ?? {}).sort()).toEqual(["FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
    expect(options.env).toMatchObject({ FOLIO_TASK_ID: taskId, FOLIO_STAGE_RUN_ID: expect.any(String) });
    expect(options.env).not.toHaveProperty("FOLIO_BASE_URL");
    expect(options.env).not.toHaveProperty("FOLIO_TOKEN");
    expect(JSON.stringify(options)).not.toMatch(/FOLIO_BASE_URL|FOLIO_TOKEN|folio_run_|mcpServers|toolPolicy/);
    for (const pattern of UNINJECTED_REQUIRED) expect(options.prompt).toMatch(pattern);
    expect(options.prompt).toMatch(/if no pre-authorized Folio entry is available on this host, stop and wait for a human to handle this stage in Folio; do not claim this stage was delivered/i);
    expect(options.prompt!.replace("Uninjected startup", "").replace(taskId, "")).not.toMatch(FORBIDDEN_PROMPT);
  });

  it.each([true, false])("keeps the injection-specific first-read on reused continuations (inject: %s)", async (inject) => {
    const desk = await setup(inject, [{ name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "" }]);
    const taskId = await desk.createTask("Uninjected reuse");
    await desk.startTask(taskId);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    await desk.engine.rejectStage(taskId, run.task_stage_id, { kind: "human", name: "Owner" }, { reason: "Try again", expectedRunId: run.id });
    await desk.bridge.drain();
    const resumed = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(resumed.attempt).toBe(2);
    expect(desk.session.sends).toHaveLength(1);
    const text = desk.session.sends[0]!.text;
    expect(text).toBe(expectedReusePrompt("Implement", 2, resumed.id, inject, ""));
    if (inject) {
      expect(text).toMatch(/omit stageRunId.*FOLIO_STAGE_RUN_ID/);
      expect(text).not.toMatch(/did not inject Folio MCP or a stage token/i);
      return;
    }
    for (const pattern of UNINJECTED_REUSE_REQUIRED) expect(text).toMatch(pattern);
    expect(text).not.toContain("stageRunId");
    expect(text).not.toContain("FOLIO_STAGE_RUN_ID");
    expect(text).not.toMatch(FORBIDDEN_PROMPT);
    expect(text.length).toBeLessThan(expectedStartupPrompt(taskId, "Uninjected reuse", "", false).length);
  });

  it("tightens stage context guidance on uninjected hosts and external sessions", async () => {
    const desk = await setup(false, [
      { name: "Design", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "", allowAgentEditTask: true },
      { name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "", allowAgentEditTask: true, defaultRejectPosition: 0 },
    ]);
    const taskId = await desk.createTask("Guidance task");
    await desk.startTask(taskId);
    const admin = await desk.issue();
    const first = await stageContext(desk, admin, taskId, "zh-CN", "REST") as StageContext;
    expect(first.rules.folioMcpInjected).toBe(false);
    expect(first.rules.modeGuidance).toBeUndefined();
    expect(first.rules.futureStageGuidance).toBeUndefined();
    expect(first.rules.canReject).toBe(false);
    expect(first.rules.canEditTask).toBe(false);
    expect(first.rules.editableFields).toEqual([]);
    expect(first.rules.rejectGuidance).toMatch(/no earlier stage/i);
    expect(first.rules.rejectGuidance).not.toMatch(/stage token/i);
    expect(first.rules.editGuidance).toMatch(/did not inject a stage token.*cannot call update_task/i);
    expect(first.rules.evidenceGuidance).toBeUndefined();
    expect(first.readMore.evidences).toBeUndefined();
    expect(first.readMore.attachments).toBeUndefined();
    expectUninjectedAuth(first.rules.authGuidance);
    expectUninjectedDelivery(first.rules.deliveryGuidance);
    expect([first.rules.authGuidance, first.rules.deliveryGuidance, first.rules.rejectGuidance, first.rules.editGuidance].join("\n")).not.toMatch(HAN);
    expect(JSON.stringify(first)).not.toContain("mcp-cli");
    expect(await stageContext(desk, admin, taskId, "en", "REST")).toEqual(first);
    expect(await stageContext(desk, admin, taskId, "zh-CN", "MCP")).toEqual(first);
    expect(await stageContext(desk, admin, taskId, "en", "MCP")).toEqual(first);

    const firstRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    await desk.engine.deliverStage(taskId, firstRun.id, { kind: "human", name: "Owner" }, { summary: "Design done" });
    desk.store.collaboration.insertAttachment({
      id: "att_guidance_1", task_id: taskId, stage_run_id: null, filename: "spec.txt", mime_type: "text/plain",
      size_bytes: 12, sha256: "a".repeat(64), storage_backend: "local", storage_key: "att_guidance_1",
      uploaded_by_type: "human", uploaded_by_name: "Owner", created_at: "2026-12-19T00:00:00.000Z",
    });
    const second = await stageContext(desk, admin, taskId, "zh-CN", "REST") as StageContext;
    expect(second.rules.folioMcpInjected).toBe(false);
    expect(second.rules.modeGuidance).toBeUndefined();
    expect(second.rules.futureStageGuidance).toBeUndefined();
    expect(second.rules.canReject).toBe(true);
    expect(second.rules.canEditTask).toBe(false);
    expectUninjectedAuth(second.rules.authGuidance);
    expect(second.rules.rejectGuidance).toMatch(/call reject_stage with the current stageId, targetStageId, expectedRunId, and a reason via a pre-authorized entry/i);
    expect(second.rules.rejectGuidance).toMatch(/leave the blocker for a human in Folio/i);
    expect(second.rules.rejectGuidance).not.toMatch(/never read site credentials|session cookie|temporary admin token|an authorized admin entry/i);
    expect(second.rules.editGuidance).toMatch(/did not inject a stage token.*cannot call update_task/i);
    expectUninjectedDelivery(second.rules.deliveryGuidance);
    expectUninjectedAttachments(second.readMore.attachments);
    expect([second.rules.authGuidance, second.rules.deliveryGuidance, second.rules.rejectGuidance, second.rules.editGuidance, second.readMore.attachments].join("\n")).not.toMatch(HAN);
    expect(JSON.stringify(second)).not.toContain("mcp-cli");

    // External-session runs follow the same uninjected path even when the host injects Folio MCP.
    const injectedDesk = await setup(true, [
      { name: "Design", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "", allowAgentEditTask: true },
      { name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "", allowAgentEditTask: true, defaultRejectPosition: 0 },
    ]);
    const injectedTask = await injectedDesk.createTask("Injected task");
    await injectedDesk.startTask(injectedTask);
    const injectedAdmin = await injectedDesk.issue();
    const before = await stageContext(injectedDesk, injectedAdmin, injectedTask, "en", "REST") as StageContext;
    expect(before.rules.folioMcpInjected).toBe(true);
    expect(before.rules.authGuidance).toBeUndefined();
    expect(before.rules.modeGuidance).toBeUndefined();
    expect(before.rules.futureStageGuidance).toBeUndefined();
    expect(before.rules.deliveryGuidance).toBe("When finished, call deliver_stage with a delivery summary. Omit stageRunId or use this run's ID, never an old run ID. Only the current open run can be delivered. Human-only stages require authorization.");
    expect(before.rules.rejectGuidance).toContain("A stage token cannot send this task back because there is no earlier stage.");
    expect(before.readMore.attachments).toBeUndefined();
    const externalRun = injectedDesk.store.runs.getStageRun(injectedDesk.store.tasks.getTask(injectedTask)!.current_run_id!)!;
    injectedDesk.store.runs.markExternalSession(externalRun.id);
    const external = await stageContext(injectedDesk, injectedAdmin, injectedTask, "zh-CN", "MCP") as StageContext;
    expect(external.rules.folioMcpInjected).toBe(false);
    expect(external.rules.canEditTask).toBe(false);
    expect(external.rules.editableFields).toEqual([]);
    expect(external.rules.editGuidance).toMatch(/did not inject a stage token.*cannot call update_task/i);
    expect(external.readMore.attachments).toBeUndefined();
    expectUninjectedAuth(external.rules.authGuidance);
    expectUninjectedDelivery(external.rules.deliveryGuidance);
    expect([external.rules.authGuidance, external.rules.deliveryGuidance, external.rules.rejectGuidance, external.rules.editGuidance].join("\n")).not.toMatch(HAN);
    expect(JSON.stringify(external)).not.toContain("mcp-cli");
  });
});