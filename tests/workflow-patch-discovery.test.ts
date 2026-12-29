import { afterEach, describe, expect, it } from "vitest";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const toolName = "patch_task_workflow";
let desk: { root: string; close: () => Promise<void> } | undefined;

afterEach(async () => {
  if (!desk) return;
  const opened = desk;
  desk = undefined;
  await opened.close();
  await cleanup(opened.root);
});

type Schema = {
  type: string | string[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
};

function assertFlatEnglish(schema: Schema) {
  for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(schema).not.toHaveProperty(key);
  if (schema.description) expect(schema.description).not.toMatch(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/);
  for (const child of Object.values(schema.properties ?? {})) assertFlatEnglish(child);
  if (schema.items) assertFlatEnglish(schema.items);
}

async function fixture() {
  const opened = await boot({ session: new FakeSession() });
  desk = opened;
  const auth = await login(opened.app, opened.passphrase);
  const post = (url: string, body: object) => opened.app.request(`http://localhost${url}`, authed(auth, {
    method: "POST", body: JSON.stringify(body),
  }));
  const project = await post("/api/projects", { name: "Patch fixture", defaultConnectionId: catalogConnectionFor(opened.store), defaultCwd: "/work/app" });
  expect(project.status).toBe(201);
  const projectId = (await project.json() as { project: { id: string } }).project.id;
  const client = await post("/api/tokens", { name: "Workflow admin" });
  expect(client.status).toBe(201);
  const admin = (await client.json() as { secret: string }).secret;

  async function rpc(token: string, method: string, params: object = {}) {
    const response = await opened.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    return await response.json() as { result: { isError?: boolean; content?: [{ text: string }]; tools?: { name: string; inputSchema: Schema }[] } };
  }
  async function listed(token: string) {
    const { result } = await rpc(token, "tools/list");
    return result.tools!.find((tool) => tool.name === toolName)?.inputSchema;
  }
  async function call(token: string, name: string, args: object) {
    const { result } = await rpc(token, "tools/call", { name, arguments: args });
    return { isError: result.isError ?? false, body: JSON.parse(result.content![0].text) as unknown };
  }
  async function start(allowAgentEditFutureStages: boolean) {
    const agentStage = { kind: "agent", provider: "omp/test/model" };
    const result = await call(admin, "create_task", {
      projectId, title: "Workflow discovery", autoStart: true,
      stages: [
        { ...agentStage, name: "Current", allowAgentEditFutureStages },
        { ...agentStage, name: "Implement" },
        { ...agentStage, name: "Obsolete" },
        { kind: "human_only", name: "Accept", defaultRejectPosition: 1 },
      ],
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    const { task: { id: taskId, currentStageId: expectedStageId, currentRunId: expectedRunId } } = result.body as {
      task: { id: string; currentStageId: string; currentRunId: string };
    };
    return {
      taskId, expectedStageId, expectedRunId,
      token: bindRunToken(opened.store, expectedRunId),
      stages: () => opened.store.workflow.listTaskStages(taskId),
      patch: (token: string, ops: object[], override: object = {}) => call(token, toolName, {
        taskId, expectedStageId, expectedRunId, ops, reason: "Check workflow patch contract", ...override,
      }),
    };
  }
  return { opened, admin, listed, start };
}

describe("live workflow patch discovery", () => {
  it("publishes the five flat operation shapes without changing actor visibility or anchors", async () => {
    const { admin, listed, start } = await fixture();
    const allowed = await start(true);
    const denied = await start(false);
    const client = (await listed(admin))!;
    const stage = (await listed(allowed.token))!;
    expect(await listed(denied.token)).toBeUndefined();
    const deniedTarget = denied.stages()[1]!;
    expect(await denied.patch(denied.token, [{ op: "update_stage", stageId: deniedTarget.id, fields: { name: "Denied" } }]))
      .toMatchObject({ isError: true, body: { status: 403, code: "forbidden" } });
    expect(denied.stages()[1]?.name).toBe(deniedTarget.name);
    expect(client.required).toEqual(expect.arrayContaining(["taskId", "ops", "reason", "expectedStageId", "expectedRunId"]));
    expect(stage.required).not.toContain("taskId");
    for (const schema of [client, stage]) {
      assertFlatEnglish(schema);
      const ops = schema.properties!.ops!;
      expect(ops).toMatchObject({ type: "array", minItems: 1, maxItems: 60 });
      expect(ops.items).toMatchObject({ type: "object", required: ["op"], properties: {
        op: { enum: ["update_stage", "insert_stage", "remove_stage", "reorder_stages", "update_policy"] },
        stageId: { type: "string" }, stageIds: { type: "array", items: { type: "string" } },
        at: { type: "integer", minimum: 0, maximum: 30 },
        id: { type: "string" }, sourceStageId: { type: ["string", "null"] },
        maxRejects: { type: "integer", minimum: 1, maximum: 20 },
        rejectLimitPrompt: { maxLength: 4000 },
        archiveAgentOnStageDeliver: { type: "boolean" }, archiveWorkspaceOnWorkflowComplete: { type: "boolean" }, reuseStageAgent: { type: "boolean" },
        stage: { required: ["name", "kind"], properties: { kind: { enum: ["agent", "human_only", "delay"] } } },
      } });
      expect(ops.items!.properties!.op!.description).toMatch(/update_stage:.*stageId.*fields.*insert_stage:.*at.*stage.*remove_stage:.*stageId.*reorder_stages:.*stageIds.*update_policy:/s);
      for (const key of ["fields", "stage"]) {
        const props = ops.items!.properties![key]!.properties!;
        expect(props).not.toHaveProperty("id");
        expect(props).not.toHaveProperty("allowAgentSpawnTasks");
        expect(props.modelCandidates).toMatchObject({ type: "array", maxItems: 16, items: {
          required: ["provider"], properties: { modeId: { type: ["string", "null"] }, fast: { type: "boolean" } },
        } });
        expect(props.resourceClaims).toMatchObject({ type: ["array", "null"], items: { required: ["poolId", "cost"] } });
      }
    }
  });

  it("runs the five documented operations, and leaves the workflow untouched on invalid or forbidden patches", async () => {
    const { opened, admin, start } = await fixture();
    const { taskId, token, stages, patch, expectedStageId } = await start(true);
    const [, implement, obsolete, accept] = stages();
    const changeModel = { op: "update_stage", stageId: implement!.id, fields: { modelCandidates: [{ provider: "omp/test/alternate", modeId: "review", fast: true }] } };
    const insert = { op: "insert_stage", at: 2, id: "tstg_cooldown", stage: { name: "Cooldown", kind: "delay", delaySeconds: 60 } };
    const remove = { op: "remove_stage", stageId: obsolete!.id };
    const reorder = { op: "reorder_stages", stageIds: [insert.id, implement!.id, accept!.id] };
    const policy = { op: "update_policy", maxRejects: 5, rejectLimitPrompt: "Review the failing checks.", reuseStageAgent: false };
    const applied = await patch(admin, [changeModel, insert, remove, reorder, policy]);
    expect(applied.isError, JSON.stringify(applied.body)).toBe(false);
    expect(stages().map(({ id }) => id)).toEqual([expectedStageId, ...reorder.stageIds]);
    expect(stages()[1]?.delay_seconds).toBe(60);
    expect(JSON.parse(stages()[2]!.model_candidates_json)).toEqual([{ provider: "omp/test/alternate", modeId: "review", thinkingOptionId: null, fast: true }]);
    expect(stages()[3]?.default_reject_position).toBe(2);
    expect(opened.store.tasks.getTask(taskId)).toMatchObject({ max_rejects: 5, reject_limit_prompt: policy.rejectLimitPrompt, reuse_stage_agent: 0 });

    const snapshot = () => [stages(), opened.store.tasks.getTask(taskId), opened.store.collaboration.listActivity(taskId)];
    const before = snapshot();
    const invalid: Array<{ ops: object[]; status: number; code: string; asStage?: boolean; override?: object }> = [
      { ops: [{ op: "update_stage", stageId: implement!.id, name: "Not in fields" }], status: 400, code: "bad_field" },
      { ops: [{ op: "update_stage", stageId: implement!.id, fields: { allowAgentSpawnTasks: true } }], status: 400, code: "bad_field" },
      { ops: [{ op: "update_stage", stageId: implement!.id, fields: { kind: "delay" } }], status: 409, code: "migration_kind_immutable" },
      { ops: [{ op: "insert_stage", position: 2, stage: insert.stage }], status: 400, code: "bad_field" },
      { ops: [{ op: "insert_stage", at: 0, stage: insert.stage }], status: 409, code: "migration_current_stage_protected" },
      { ops: [{ op: "insert_stage", at: 4, stage: { name: "Model missing", kind: "agent" } }], status: 400, code: "stage_env_missing" },
      { ops: [{ op: "update_stage", stageId: insert.id, fields: { waitUntilTime: "12:00" } }], status: 409, code: "bad_field" },
      { ops: [{ op: "remove_stage", stageId: expectedStageId }], status: 409, code: "migration_current_stage_protected" },
      { ops: [{ op: "reorder_stages", stageIds: reorder.stageIds.slice(1) }], status: 409, code: "bad_field" },
      { ops: [{ op: "reorder_stages", stageIds: [insert.id, insert.id, accept!.id] }], status: 409, code: "bad_field" },
      { ops: [{ ...policy, maxRejects: 21 }], status: 400, code: "bad_field" },
      { ops: [policy], status: 403, code: "future_policy_forbidden", asStage: true },
      { ops: [{ ...remove, stageId: accept!.id }], status: 403, code: "future_human_gate", asStage: true },
      { ops: [{ ...changeModel, fields: { sharedPromptId: null } }], status: 403, code: "forbidden", asStage: true },
      { ops: [changeModel], status: 409, code: "not_current", override: { expectedRunId: "stale-run" } },
    ];
    for (const item of invalid) {
      const result = await patch(item.asStage ? token : admin, item.ops, item.override);
      expect(result, JSON.stringify(item.ops)).toMatchObject({ isError: true, body: { status: item.status, code: item.code } });
      expect(snapshot()).toEqual(before);
    }
    expect(await patch(admin, [{ ...remove, stageId: implement!.id }])).toMatchObject({ isError: false });
    expect(stages().find((stage) => stage.id === accept!.id)?.default_reject_position).toBeNull();
  });
});
