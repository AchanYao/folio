import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type StageFlags = {
  allowAgentEditTask?: boolean;
  allowAgentSpawnTasks?: boolean;
  allowAgentEditFutureStages?: boolean;
  allowAgentSubmitSetupProposal?: boolean;
  allowAgentDispatch?: boolean;
};

type ListedTool = {
  name: string;
  inputSchema: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
    oneOf?: unknown;
    anyOf?: unknown;
  };
};

const RUN_EDIT_KEYS = ["acceptanceCriteria", "description", "reason", "taskId", "title"];
const RUN_REJECT_KEYS = ["nextAction", "reason", "targetStageId", "taskId"];
const OPTIONAL_ADMIN_TASK_ID_TOOLS = new Set(["get_dispatch_context", "list_model_switch_events", "list_task_events"]);
const CONDITIONAL = [
  "reject_stage",
  "update_task",
  "spawn_child_tasks",
  "patch_task_workflow",
  "get_setup_context",
  "submit_setup_proposal",
  "get_dispatch_context",
  "dispatch_task",
] as const;

describe("mcp tool contract", () => {
  it("snapshots tool names for each real actor and conditional grant", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    const project = await send(desk, auth, "POST", "/api/projects", {
      name: "契约",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/app",
    });
    expect(project.status).toBe(201);
    const projectId = nestedId(await project.json(), "project");
    const adminResponse = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
    expect(adminResponse.status).toBe(201);
    const admin = stringField(await adminResponse.json(), "secret");

    const cases: Array<{ name: string; later: boolean; flags: StageFlags }> = [
      { name: "run_base", later: false, flags: {} },
      { name: "run_with_reject", later: true, flags: {} },
      { name: "run_with_edit_task", later: false, flags: { allowAgentEditTask: true } },
      { name: "run_with_spawn_tasks", later: false, flags: { allowAgentSpawnTasks: true } },
      { name: "run_with_edit_future_stages", later: false, flags: { allowAgentEditFutureStages: true } },
      { name: "run_with_setup_proposal", later: false, flags: { allowAgentSubmitSetupProposal: true } },
      { name: "run_with_dispatch", later: false, flags: { allowAgentDispatch: true } },
      {
        name: "run_all_enabled",
        later: true,
        flags: {
          allowAgentEditTask: true,
          allowAgentSpawnTasks: true,
          allowAgentEditFutureStages: true,
          allowAgentSubmitSetupProposal: true,
          allowAgentDispatch: true,
        },
      },
    ];

    const listed: Record<string, ListedTool[]> = {
      admin: await tools(desk, admin),
    };
    for (const item of cases) {
      const token = await stageToken(desk, auth, projectId, connectionId, item.name, item.later, item.flags);
      listed[item.name] = await tools(desk, token);
    }

    const names = Object.fromEntries(
      Object.entries(listed).map(([name, catalog]) => [name, catalog.map((tool) => tool.name).sort(byCodePoint)]),
    );
    expect(names.admin).toEqual(expect.arrayContaining(["get_inbox", "approve_stage", "spawn_child_tasks", "submit_setup_proposal"]));
    expect(conditionalOf(names.run_base ?? [])).toEqual([]);
    expect(conditionalOf(names.run_with_reject ?? [])).toEqual(["reject_stage"]);
    expect(conditionalOf(names.run_with_edit_task ?? [])).toEqual(["update_task"]);
    expect(conditionalOf(names.run_with_spawn_tasks ?? [])).toEqual(["spawn_child_tasks"]);
    expect(conditionalOf(names.run_with_edit_future_stages ?? [])).toEqual(["patch_task_workflow"]);
    expect(conditionalOf(names.run_with_setup_proposal ?? [])).toEqual(["get_setup_context", "submit_setup_proposal"]);
    expect(conditionalOf(names.run_with_dispatch ?? [])).toEqual(["get_dispatch_context", "dispatch_task"]);
    expect(conditionalOf(names.run_all_enabled ?? [])).toEqual([...CONDITIONAL]);

    for (const catalog of Object.values(listed)) {
      for (const tool of catalog) {
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.inputSchema).not.toHaveProperty("oneOf");
        expect(tool.inputSchema).not.toHaveProperty("anyOf");
      }
    }
    for (const name of OPTIONAL_ADMIN_TASK_ID_TOOLS) {
      const tool = listed.admin?.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool?.inputSchema.properties).toHaveProperty("taskId");
      expect(tool?.inputSchema.required ?? []).not.toContain("taskId");
    }
    for (const tool of listed.admin ?? []) {
      if (tool.inputSchema.properties && Object.hasOwn(tool.inputSchema.properties, "taskId")) {
        if (OPTIONAL_ADMIN_TASK_ID_TOOLS.has(tool.name)) {
          expect(tool.inputSchema.required ?? []).not.toContain("taskId");
        } else {
          expect(tool.inputSchema.required ?? []).toContain("taskId");
        }
      }
    }
    const adminUpdate = listed.admin?.find((tool) => tool.name === "update_task");
    const adminReject = listed.admin?.find((tool) => tool.name === "reject_stage");
    const adminUpdateTemplate = listed.admin?.find((tool) => tool.name === "update_template");
    const adminUpdateProject = listed.admin?.find((tool) => tool.name === "update_project");
    const adminUpdateRole = listed.admin?.find((tool) => tool.name === "update_role");
    expect(Object.keys(adminUpdate?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["taskId", "status", "projectId"]));
    expect(Object.keys(adminReject?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["taskId", "stageId", "expectedRunId"]));
    expect(adminUpdateTemplate?.inputSchema.properties).toHaveProperty("version");
    expect(adminUpdateTemplate?.inputSchema.required ?? []).toContain("version");
    expect(adminUpdateProject?.inputSchema.properties).toHaveProperty("version");
    expect(adminUpdateProject?.inputSchema.required ?? []).toContain("version");
    expect(adminUpdateRole?.inputSchema.properties).toHaveProperty("version");
    expect(adminUpdateRole?.inputSchema.required ?? []).toContain("version");
    expect(listed.admin?.find((tool) => tool.name === "update_prompt_template")?.inputSchema.required).toEqual(["version"]);
    for (const configTool of ["list_roles", "get_role", "create_role", "update_role", "delete_role",
      "list_prompt_templates", "get_prompt_template", "create_prompt_template", "update_prompt_template", "delete_prompt_template"]) {
      expect(names.admin).toContain(configTool);
      for (const [catalogName, catalogNames] of Object.entries(names)) {
        if (catalogName !== "admin") expect(catalogNames).not.toContain(configTool);
      }
      const schema = listed.admin?.find((tool) => tool.name === configTool);
      expect(/[\u3400-\u9fff]/.test(JSON.stringify(schema))).toBe(false);
    }
    assertNarrow(listed.run_with_edit_task ?? [], "update_task", RUN_EDIT_KEYS, ["reason"]);
    assertNarrow(listed.run_with_reject ?? [], "reject_stage", RUN_REJECT_KEYS, ["reason"]);
    assertNarrow(listed.run_all_enabled ?? [], "update_task", RUN_EDIT_KEYS, ["reason"]);
    assertNarrow(listed.run_all_enabled ?? [], "reject_stage", RUN_REJECT_KEYS, ["reason"]);

    expect(names).toMatchSnapshot();
  });
});

function conditionalOf(names: string[]): string[] {
  return CONDITIONAL.filter((name) => names.includes(name));
}

function assertNarrow(catalog: ListedTool[], name: string, keys: string[], required: string[]): void {
  const tool = catalog.find((item) => item.name === name);
  expect(tool, name).toBeTruthy();
  expect(Object.keys(tool?.inputSchema.properties ?? {}).sort(byCodePoint)).toEqual(keys);
  expect([...(tool?.inputSchema.required ?? [])].sort(byCodePoint)).toEqual([...required].sort(byCodePoint));
}

async function stageToken(
  desk: OpenedFolio & { root: string },
  auth: { cookie: string; csrf: string },
  projectId: string,
  connectionId: string,
  title: string,
  later: boolean,
  flags: StageFlags,
): Promise<string> {
  const template = await send(desk, auth, "POST", "/api/templates", {
    name: title,
    catalogConnectionId: connectionId,
    stages: later
      ? [humanStage("前序", 0), agentStage("实现", 1, flags)]
      : [agentStage("实现", 0, flags)],
  });
  expect(template.status, title).toBe(201);
  const templateId = nestedId(await template.json(), "template");
  const created = await send(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(created.status, title).toBe(201);
  const taskId = nestedId(await created.json(), "task");
  const started = await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status, `${title} start`).toBe(200);
  const task = desk.store.tasks.getTask(taskId);
  expect(task?.current_stage_id, title).toBeTruthy();
  expect(task?.current_run_id, title).toBeTruthy();
  if (later) {
    const current = desk.store.workflow.getTaskStage(task!.current_stage_id!)!;
    expect(current.kind).toBe("human_only");
    const approved = await send(desk, auth, "POST", `/api/tasks/${taskId}/stages/${current.id}/approve`, {
      summary: "前序完成",
      expectedRunId: task!.current_run_id,
    });
    expect(approved.status, `${title} approve`).toBe(200);
  }
  const currentTask = desk.store.tasks.getTask(taskId)!;
  const stage = desk.store.workflow.getTaskStage(currentTask.current_stage_id!)!;
  expect(stage.kind).toBe("agent");
  expect(stage.position > 0).toBe(later);
  expect(stage.allow_agent_edit_task).toBe(flags.allowAgentEditTask ? 1 : 0);
  expect(stage.allow_agent_spawn_tasks).toBe(flags.allowAgentSpawnTasks ? 1 : 0);
  expect(stage.allow_agent_edit_future_stages).toBe(flags.allowAgentEditFutureStages ? 1 : 0);
  expect(stage.allow_agent_submit_setup_proposal).toBe(flags.allowAgentSubmitSetupProposal ? 1 : 0);
  expect(stage.allow_agent_dispatch).toBe(flags.allowAgentDispatch ? 1 : 0);
  const run = desk.store.runs.getStageRun(currentTask.current_run_id!);
  expect(run?.status).toBe("starting");
  return bindRunToken(desk.store, currentTask.current_run_id!);
}

function agentStage(name: string, position: number, flags: StageFlags) {
  return {
    name,
    position,
    kind: "agent",
    autoAdvance: true,
    promptTemplate: "做完",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...flags,
  };
}

function humanStage(name: string, position: number) {
  return { name, position, kind: "human_only", autoAdvance: true, promptTemplate: "确认" };
}

async function tools(desk: OpenedFolio, token: string): Promise<ListedTool[]> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return toolCatalog(body);
}

function toolCatalog(body: unknown): ListedTool[] {
  if (!body || typeof body !== "object" || !("result" in body)) throw new Error("tools/list 没有 result");
  const result = body.result;
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) {
    throw new Error("tools/list 没有 tools");
  }
  return result.tools.map((tool) => {
    if (!tool || typeof tool !== "object" || !("name" in tool) || typeof tool.name !== "string") {
      throw new Error("工具缺少 name");
    }
    if (!("inputSchema" in tool) || !tool.inputSchema || typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema)) {
      throw new Error(`${tool.name} 缺少 inputSchema`);
    }
    const schema = tool.inputSchema;
    const rawProperties = "properties" in schema ? schema.properties : undefined;
    const properties = rawProperties && typeof rawProperties === "object" && !Array.isArray(rawProperties)
      ? Object.fromEntries(Object.entries(rawProperties))
      : undefined;
    const requiredRaw: unknown = "required" in schema ? schema.required : undefined;
    const required = Array.isArray(requiredRaw)
      ? requiredRaw.flatMap((item: unknown) => typeof item === "string" ? [item] : [])
      : undefined;
    return {
      name: tool.name,
      inputSchema: {
        ...("type" in schema && typeof schema.type === "string" ? { type: schema.type } : {}),
        ...(properties ? { properties } : {}),
        ...(required ? { required } : {}),
        ...("oneOf" in schema ? { oneOf: schema.oneOf } : {}),
        ...("anyOf" in schema ? { anyOf: schema.anyOf } : {}),
      },
    };
  });
}

function nestedId(body: unknown, key: "project" | "template" | "task"): string {
  if (!body || typeof body !== "object") throw new Error(`missing ${key}`);
  const record = Object.entries(body).find(([name]) => name === key)?.[1];
  if (!record || typeof record !== "object" || !("id" in record) || typeof record.id !== "string") {
    throw new Error(`missing ${key} id`);
  }
  return record.id;
}

function stringField(body: unknown, key: string): string {
  if (!body || typeof body !== "object") throw new Error(`missing ${key}`);
  const value = Object.entries(body).find(([name]) => name === key)?.[1];
  if (typeof value !== "string" || value.length === 0) throw new Error(`missing ${key}`);
  return value;
}

function send(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function byCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
