import { afterEach, expect, it } from "vitest";
import type { ModelCandidate } from "../shared/dto/connection.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { CreateAgentOptions, FastCapability, SwitchAgentModelOptions, SwitchAgentProviderOptions } from "../server/domain/ports/paseo.js";
import type { DeskConnectionState } from "../server/paseo/official.js";
import type { OpenedFolio } from "../server/open.js";
import type { FastOptions } from "../server/paseo/fast-option.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const models = [
  { provider: "omp/viate/sol", modeId: "full", thinkingOptionId: "high", fast: false },
  { provider: "codex/sol", modeId: null, thinkingOptionId: null, fast: true },
  { provider: "antigravity/neon", modeId: null, thinkingOptionId: null },
];

class FastSession extends FakeSession {
  readonly firstTurns: Array<{ provider: string; fast: FastOptions | undefined }> = [];
  readonly patches: Array<FastOptions | undefined> = [];
  epoch = 1;
  beforeCapability?: () => void;

  override getConnectionState(): DeskConnectionState {
    return { ...super.getConnectionState(), epoch: this.epoch };
  }

  async candidateFastCapability({ provider }: ModelCandidate): Promise<FastCapability> {
    this.beforeCapability?.();
    if (provider.startsWith("omp/")) return "fast_mode";
    if (provider.startsWith("codex/")) return "service_tier";
    return "unsupported";
  }

  override async createAgent(options: CreateAgentOptions, fast?: FastOptions) {
    this.firstTurns.push({ provider: options.provider, fast });
    const agent = await super.createAgent(options);
    const current = this.agents.find(({ id }) => id === agent.agentId)!;
    current.modeId = options.modeId;
    current.thinkingOptionId = options.thinkingOptionId;
    return agent;
  }

  override async switchAgentModel(agentId: string, options: SwitchAgentModelOptions, fast?: FastOptions) {
    await super.switchAgentModel(agentId, options);
    this.patches.push(fast);
  }

  override async switchAgentProvider(agentId: string, options: SwitchAgentProviderOptions, fast?: FastOptions) {
    const result = await super.switchAgentProvider(agentId, options);
    this.firstTurns.push({ provider: options.provider, fast });
    return result;
  }
}

async function fixture(session?: FastSession) {
  const desk = await boot({ session });
  opened.push(desk);
  const connectionId = catalogConnectionFor(desk.store);
  const auth = await login(desk.app, desk.passphrase);
  const request = (path: string, method = "GET", body?: unknown) => desk.app.request(`http://localhost/api${path}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const templateInput = (modelCandidates: unknown[]) => ({
    name: "Candidate Fast", catalogConnectionId: connectionId,
    stages: [{ name: "Develop", kind: "agent", modelCandidates }],
  });
  return { ...desk, connectionId, request, templateInput };
}

it("preserves explicit on, off and omission across template read, reorder, and v1 sharing", async () => {
  const { request, templateInput } = await fixture();
  const created = await request("/templates", "POST", templateInput(models));
  expect(created.status).toBe(201);
  const { template } = await created.json() as { template: WorkflowTemplateDto };
  const order = [models[2], models[0], models[1]];
  const update = await request(`/templates/${template.id}`, "PATCH", {
    version: template.version, stages: [{ ...template.stages[0], modelCandidates: order }],
  });
  expect(update.status).toBe(200);
  const read = await request(`/templates/${template.id}`);
  expect((await read.json()).template.stages[0].modelCandidates).toEqual(order);
  const exported = await request(`/templates/${template.id}/export`, "POST");
  expect(exported.status).toBe(200);
  const exchange = await exported.json();
  expect(exchange.template.stages[0].modelCandidates).toEqual(order);
  const imported = await request("/templates/import/preview", "POST", exchange);
  expect(imported.status).toBe(200);
  expect((await imported.json()).template.stages[0].modelCandidates).toEqual(order);
});

it.each([[null], ["false"], [0], [{}], [[]]])("rejects a non-boolean Fast (%j) without creating a template", async (fast) => {
  const { request, store, templateInput } = await fixture();
  const before = store.templates.listWorkflowTemplates();
  const result = await request("/templates", "POST", templateInput([{ ...models[0], fast }]));
  expect(result.status).toBe(400);
  expect((await result.json()).error.code).toBe("bad_models");
  expect(store.templates.listWorkflowTemplates()).toEqual(before);
});

it("does not treat Fast as a candidate identity", async () => {
  const { request, templateInput } = await fixture();
  const result = await request("/templates", "POST", templateInput([models[0], { ...models[0], fast: true }]));
  expect(result.status).toBe(400);
  expect((await result.json()).error.code).toBe("bad_models");
});

const human = { kind: "human", name: "Reviewer" } as const;
const sol = { provider: "omp/viate/sol", modeId: "full", thinkingOptionId: "high" };
const neon = { provider: "antigravity/neon" };
const stagesFor = (...pools: ModelCandidate[][]) => pools.map((modelCandidates, i) => ({ name: `Stage ${i + 1}`, kind: "agent", modelCandidates }));

async function runningWorkflow(stages: object[], providerSwitchSupported = false) {
  const session = new FastSession();
  session.holdWaits = true;
  session.providerSwitchSupported = providerSwitchSupported;
  const desk = await fixture(session);
  const { request, connectionId, engine, store, bridge } = desk;
  await bridge.watch(connectionId);
  const { project } = await (await request("/projects", "POST", { name: "Fast project", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  const created = await request("/templates", "POST", { name: "Fast workflow", catalogConnectionId: connectionId, reuseStageAgent: true, stages });
  expect(created.status).toBe(201);
  const { template } = await created.json() as { template: WorkflowTemplateDto };
  const { task } = await (await request("/tasks", "POST", { title: "Run Fast workflow", projectId: project.id, templateId: template.id })).json();
  const taskId = task.id as string;
  await engine.startWorkflow(taskId, human);
  const current = () => store.runs.getStageRun(store.tasks.getTask(taskId)!.current_run_id!)!;
  return { ...desk, session, template, taskId, current };
}

it.each([true, false])("sets Fast to %s before the prompt, without affecting another stage or saving a running snapshot", async (fast) => {
  const f = await runningWorkflow(stagesFor([{ ...sol, fast }], [neon], [sol]));
  expect(f.session.firstTurns).toEqual([{ provider: sol.provider, fast: { fast_mode: fast } }]);
  const saved = await f.request(`/templates/${f.template.id}`, "PATCH", {
    version: f.template.version,
    stages: f.template.stages.map((stage, index) => index === 0 ? { ...stage, modelCandidates: [{ ...sol, fast: !fast }] } : stage),
  });
  expect(saved.status).toBe(200);
  const { stages } = await (await f.request(`/tasks/${f.taskId}`)).json();
  expect(stages[0].modelCandidates).toEqual([{ ...sol, fast }]);
  expect(f.session.patches).toEqual([]);
  await f.engine.deliverStage(f.taskId, f.current().id, human, { summary: "Development done" });
  await f.bridge.drain();
  await f.engine.deliverStage(f.taskId, f.current().id, human, { summary: "Review done" });
  await f.bridge.drain();
  expect(f.session.firstTurns).toEqual([
    { provider: sol.provider, fast: { fast_mode: fast } },
    { provider: neon.provider, fast: undefined },
    { provider: sol.provider, fast: undefined },
  ]);
});

it("migrates a Fast-only edit without touching the turn, then clears the managed key on send-back", async () => {
  const f = await runningWorkflow(stagesFor([{ ...sol, fast: true }]));
  const original = f.current();
  const templatePath = `/templates/${f.template.id}`;
  expect((await f.request(templatePath, "PATCH", {
    version: f.template.version, stages: [{ ...f.template.stages[0], modelCandidates: [sol] }],
  })).status).toBe(200);
  const migration = `/tasks/${f.taskId}/template-migration`;
  const preview = await f.request(`${migration}/preview`, "POST");
  expect(preview.status).toBe(200);
  const { planToken } = await preview.json();
  expect((await f.request(migration, "POST", { planToken })).status).toBe(200);
  expect(f.session.patches).toEqual([]);
  const live = f.session.agents.find(({ id }) => id === original.paseo_agent_id)!;
  const labels = live.labels!;
  f.session.agents = [{ ...live, labels: Object.fromEntries(Object.entries(labels).filter(([key]) => !key.startsWith("folio.fast."))) }];
  f.session.emitAgents();
  f.session.agents = [live]; // Daemon can confirm ownership even though the directory lacks the label.
  await f.engine.rejectStage(f.taskId, original.task_stage_id, human, { reason: "Recheck with defaults", expectedRunId: original.id });
  await f.bridge.drain();
  expect(f.current()).toMatchObject({ paseo_agent_id: original.paseo_agent_id, attempt: 2 });
  expect(f.session.firstTurns).toHaveLength(1);
  expect(f.session.patches).toEqual([{ fast_mode: null }]);
});

it.each([false, true])("applies the Codex backup's explicit off on a cross-provider fallback (native: %s)", async (native) => {
  const codex = { provider: "codex/sol", fast: false };
  const f = await runningWorkflow(stagesFor([{ ...sol, fast: true }, codex]), native);
  f.session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await expect.poll(() => f.current().provider).toBe(codex.provider);
  expect(f.session.firstTurns).toEqual([
    { provider: sol.provider, fast: { fast_mode: true } },
    { provider: codex.provider, fast: { service_tier: "default" } },
  ]);
  const { runs } = await (await f.request(`/tasks/${f.taskId}`)).json();
  expect(runs[0].fallbackHistory).toMatchObject([{ toFast: false }]);
});

it("continues with the selected same-family default without copying Fast into another provider", async () => {
  const f = await runningWorkflow(stagesFor([{ ...sol, fast: true }, { provider: "omp/viate/backup" }, neon]), true);
  f.session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await expect.poll(() => f.current().candidate_index).toBe(1);
  expect(f.session.patches).toEqual([{ fast_mode: null }]);
  f.session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await expect.poll(() => f.current().candidate_index).toBe(2);
  expect(f.session.firstTurns.at(-1)).toEqual({ provider: neon.provider, fast: undefined });
  const { runs } = await (await f.request(`/tasks/${f.taskId}`)).json();
  expect(runs[0].fallbackHistory[1]).not.toHaveProperty("toFast");
});

it("reports an unapplied override when the execution host does not support Fast", async () => {
  const f = await runningWorkflow(stagesFor([{ ...neon, fast: true }]));
  expect(f.session.firstTurns).toEqual([{ provider: neon.provider, fast: undefined }]);
  expect(f.store.collaboration.listActivity(f.taskId)).toContainEqual(expect.objectContaining({ kind: "stage_fast_unavailable" }));
  const query = new URLSearchParams({ provider: neon.provider });
  const response = await f.request(`/connections/${f.connectionId}/catalog/fast?${query}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ fast: false });
});

it("does not create on a reconnected transport when Fast discovery started on the old epoch", async () => {
  const session = new FastSession();
  const f = await fixture(session);
  await f.bridge.watch(f.connectionId);
  const generation = f.store.connections.getConnection(f.connectionId)!.endpoint_generation;
  session.beforeCapability = () => { session.epoch += 1; };
  await expect(f.bridge.createAgent(f.connectionId, { ...sol, cwd: "/repo", title: "Test", prompt: "start", fast: true }, generation))
    .rejects.toMatchObject({ code: "not_live" });
  expect(session.firstTurns).toEqual([]);
});

it("does not claim a continuation was submitted when only the ownership label lost its receipt", async () => {
  const f = await runningWorkflow(stagesFor([neon]), true);
  f.session.failUpdateAgentLabels = Object.assign(new Error("Transport closed"), { outcome: "unknown" });
  const current = f.current();
  await expect(f.bridge.switchAgentProvider(f.connectionId, current.paseo_agent_id!, {
    ...sol, fast: false, messageId: "fast_handoff", text: "continue",
  }, current.paseo_endpoint_generation!)).rejects.toMatchObject({ code: "not_live" });
  expect(f.session.providerSwitches).toEqual([]);
});
