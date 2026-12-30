import { afterEach, expect, it } from "vitest";
import type { ModelSwitchFlow } from "../server/domain/workflow/model-switch-flow.js";
import { parsePendingSwitch, type PendingSwitch } from "../server/domain/workflow/model-switch-state.js";
import type { OpenedFolio } from "../server/open.js";
import type { ResourceResumeRecord } from "../shared/resource-pools.js";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<Pick<OpenedFolio, "close"> & { root: string }> = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function start() {
  const session = new FakeSession();
  session.holdWaits = true;
  session.providerSwitchSupported = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const post = (pathname: string, body: unknown) => desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method: "POST", body: JSON.stringify(body),
  }));
  const { connection } = await (await post("/api/connections", { name: "Host", url: "ws://127.0.0.1:6767/ws" })).json() as { connection: { id: string } };
  expect((await post(`/api/connections/${connection.id}/watch`, {})).status).toBe(200);
  const { project } = await (await post("/api/projects", { name: "Project", defaultConnectionId: connection.id, defaultCwd: "/work/app" })).json() as { project: { id: string } };
  const { template } = await (await post("/api/templates", {
    name: "Plan changed while offline", catalogConnectionId: connection.id,
    stages: [{
      name: "Work", kind: "agent", position: 0, promptTemplate: "Follow the frozen checklist.",
      modelCandidates: [{ provider: "omp/source" }, { provider: "omp/other" }],
    }],
  })).json() as { template: { id: string } };
  const { task } = await (await post("/api/tasks", { projectId: project.id, title: "Resume the same plan", templateId: template.id })).json() as { task: { id: string } };
  bindTaskSnapshot(desk.store, task.id, template.id);
  expect((await post(`/api/tasks/${task.id}/start`, {})).status).toBe(200);
  const run = desk.store.runs.listStageRuns(task.id)[0]!;
  expect(session.creates).toHaveLength(1);
  session.agents = session.agents.map((agent) => ({ ...agent, status: "error", activeTurn: null, lastError: "429 rate limit" }));
  const modelSwitch = (desk.engine as unknown as { flows: { modelSwitch: ModelSwitchFlow } }).flows.modelSwitch;
  return { desk, session, run, modelSwitch };
}

it.each([
  ["failure", "intent", "codex/frozen", "continue"],
  ["failure", "intent", "gemini/pro", "respawn"],
  ["failure", "armed", "codex/frozen", "verify"],
  ["failure", undefined, "codex/frozen", "verify"],
  ["queue", "intent", "codex/frozen", "continue"],
] as const)("%s replays %s for %s as %s even when the current policy selects a different target", async (entry, phase, provider, expected) => {
  const { desk, session, run, modelSwitch } = await start();
  const messageId = "persisted-provider-command";
  const pending: PendingSwitch = {
    nonce: messageId, messageId, transport: "continue", phase, oldAgentId: run.paseo_agent_id,
    targetProvider: provider, targetCandidateIndex: 1, targetModeId: null, targetThinkingOptionId: null,
    newTokenId: "", newTokenHash: "", reason: "429 persisted reason", lastMessage: "previous output",
    source: "mapping", ruleId: "older-rule", ruleName: "Older rule",
    fromModeId: null, fromThinkingOptionId: null, toModeId: null, toThinkingOptionId: null,
  };
  desk.store.runs.updateStageRun(run.id, { pending_switch_json: JSON.stringify(pending), updated_at: run.updated_at });
  if (entry === "queue") {
    const record: ResourceResumeRecord = {
      kind: "switch_model", phase: "sending", messageId, sourceRef: "fresh-turn", agentId: run.paseo_agent_id,
      connectionId: run.connection_id, endpointGeneration: run.paseo_endpoint_generation ?? 0,
      updatedAt: run.updated_at, meta: { switchReason: "429 fresh reason" },
    };
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", resource_resume_json: JSON.stringify(record), updated_at: run.updated_at });
    desk.store.tasks.updateTask(run.task_id, { workflow_state: "awaiting_delivery", updated_at: run.updated_at });
    await modelSwitch.executeQueuedSwitch(desk.store.runs.getStageRun(run.id)!, record);
    expect(desk.store.runs.getStageRun(run.id)?.resource_resume_json).toBeNull();
  } else {
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(run.id)!, ticket: null,
      stage: desk.store.workflow.getTaskStage(run.task_stage_id), errorText: "429 rate limit",
      observedError: "429 fresh reason", lastMessage: "new output", safeLastMessage: "new output", turnId: "fresh-turn",
    });
  }
  expect(session.switches).toEqual([]);
  expect(session.sends).toEqual([]);
  const fresh = desk.store.runs.getStageRun(run.id)!;
  if (expected === "verify") {
    expect(session.providerSwitches).toEqual([]);
    expect(session.creates).toHaveLength(1);
    expect(parsePendingSwitch(fresh.pending_switch_json)).toMatchObject({ phase: "armed", messageId, targetProvider: provider });
    expect(fresh.error).toContain("待核实");
  } else if (expected === "continue") {
    expect(session.creates).toHaveLength(1);
    expect(session.providerSwitches).toHaveLength(1);
    expect(session.providerSwitches[0]).toMatchObject({ provider, messageId });
    expect(session.providerSwitches[0]?.text).toContain("429 persisted reason");
    expect(fresh.pending_switch_json).toBeNull();
  } else {
    expect(session.providerSwitches).toEqual([]);
    expect(session.creates).toHaveLength(2);
    expect(session.creates[1]?.options.prompt).toContain("Stage instructions:\nFollow the frozen checklist.");
    expect(JSON.parse(fresh.handoff_json!)).toMatchObject({ toProvider: provider, reason: "429 persisted reason", lastMessage: "previous output" });
  }
});
