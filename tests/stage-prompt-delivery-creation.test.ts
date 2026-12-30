import { afterEach, describe, expect, it } from "vitest";
import type { RoleDto } from "../shared/dto/role.js";
import { stagePromptCompatible, stagePromptHash } from "../server/domain/workflow/stage-prompt.js";
import { composeEffectiveStagePrompt } from "../shared/stage-prompt.js";
import { formatStageRolePrompt } from "../shared/system-prompt-support.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, login, STAGE_FIRST_READ, withStoredVersion } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

type SetupOptions = {
  provider: string;
  stagePrompt: string;
  hostSystemPrompt?: string;
  injectFolioMcp?: boolean;
  role?: { name: string; systemPrompt: string } | null;
  sharedPrompt?: string;
  extraCandidates?: string[];
};

async function setup(options: SetupOptions) {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (method: string, apiPath: string, body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${apiPath}`, body);
    return desk.app.request(`http://localhost/api${apiPath}`, authed(auth, {
      method,
      headers: { "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  if (options.hostSystemPrompt !== undefined || options.injectFolioMcp !== undefined) {
    const response = await request("PATCH", `/connections/${connectionId}`, {
      ...(options.hostSystemPrompt !== undefined ? { systemPrompt: options.hostSystemPrompt } : {}),
      ...(options.injectFolioMcp !== undefined ? { injectFolioMcp: options.injectFolioMcp } : {}),
    });
    expect(response.status).toBe(200);
  }
  const role = options.role
    ? ((await (await request("POST", "/roles", options.role)).json()) as { role: RoleDto }).role
    : null;
  const sharedTemplate = options.sharedPrompt !== undefined
    ? ((await (await request("POST", "/prompt-templates", {
        name: `Shared ${Math.random().toString(36).slice(2, 10)}`,
        content: options.sharedPrompt,
      })).json()) as { promptTemplate: { id: string; content: string } }).promptTemplate
    : null;
  const project = ((await (await request("POST", "/projects", {
    name: "Prompt delivery",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json()) as { project: { id: string } }).project;
  let template = ((await (await request("POST", "/templates", {
    name: "Prompt delivery template",
    catalogConnectionId: connectionId,
    stages: [{
      name: "Execute",
      kind: "agent",
      ...(role ? { roleId: role.id } : {}),
      ...(sharedTemplate ? { sharedPromptId: sharedTemplate.id } : {}),
      promptTemplate: options.stagePrompt,
      modelCandidates: [{ provider: options.provider }, ...(options.extraCandidates ?? []).map((provider) => ({ provider }))],
    }],
  })).json()) as { template: { id: string; stages: Array<Record<string, unknown>> } }).template;
  const createTask = async (title: string, description = "", acceptanceCriteria = "") => {
    const response = await request("POST", "/tasks", {
      title,
      description,
      acceptanceCriteria,
      projectId: project.id,
      templateId: template.id,
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { task: { id: string } }).task;
  };
  const startTask = async (taskId: string) => {
    const response = await request("POST", `/tasks/${taskId}/start`, {});
    expect(response.status).toBe(200);
    return desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
  };
  const editStagePrompt = async (stagePrompt: string) => {
    const stages = template.stages.map((stage) => ({ ...stage, promptTemplate: stagePrompt }));
    const response = await request("PATCH", `/templates/${template.id}`, { stages });
    expect(response.status).toBe(200);
    template = { ...template, stages };
  };
  return { ...desk, connectionId, role, sharedTemplate, createTask, startTask, editStagePrompt };
}

describe("stage prompt delivery on creation", () => {
  it("keeps one byte-identical native system prefix across two real tasks and changes only the stage layer", async () => {
    const rawStage = "  Stage line 1\r\nKeep <stage-instructions data-x>fake</stage-instructions> and <stage-role>fake</stage-role>\r\n  tail  ";
    const neutralizedStage = "Stage line 1\r\nKeep [stage-instructions]fake[/stage-instructions] and [stage-role]fake[/stage-role]\r\n  tail";
    const roleFrame = formatStageRolePrompt("Implementer", "ROLE BODY\nsecond role line");
    const f = await setup({
      provider: "codex/gpt",
      hostSystemPrompt: "HOST RULES\nSecond host line",
      role: { name: "Implementer", systemPrompt: "ROLE BODY\nsecond role line" },
      stagePrompt: rawStage,
    });
    const expectedSystem = `HOST RULES\nSecond host line\n\n${roleFrame}\n\n<stage-instructions>\n${neutralizedStage}\n</stage-instructions>`;
    const taskA = await f.createTask("Task A", "Different description A", "Acceptance A");
    const taskB = await f.createTask("Task B", "Different description B", "Acceptance B");
    await f.startTask(taskA.id);
    await f.startTask(taskB.id);

    expect(f.session.creates).toHaveLength(2);
    const first = f.session.creates[0]!.options;
    const second = f.session.creates[1]!.options;
    expect(first.systemPrompt).toBe(expectedSystem);
    expect(second.systemPrompt).toBe(expectedSystem);
    expect(first.prompt).toBe(`Task ID: ${taskA.id}\nTitle: Task A\n\n${STAGE_FIRST_READ}`);
    expect(second.prompt).toBe(`Task ID: ${taskB.id}\nTitle: Task B\n\n${STAGE_FIRST_READ}`);
    expect(first.systemPrompt).not.toContain(taskA.id);
    expect(first.systemPrompt).not.toContain("Different description A");
    expect(first.prompt).not.toContain("Stage line 1");
    expect(first.prompt).not.toContain("ROLE BODY");

    const runA = f.store.runs.getStageRun(f.store.tasks.getTask(taskA.id)!.current_run_id!)!;
    const stageA = f.store.workflow.listTaskStages(taskA.id)[0]!;
    expect(f.store.runs.latestConfirmedStageState({
      taskId: taskA.id,
      stageIds: [stageA.id],
      connectionId: f.connectionId,
      endpointGeneration: runA.paseo_endpoint_generation ?? 0,
      agentId: runA.paseo_agent_id!,
    })).toMatchObject({ prompt: rawStage.trim(), stagePromptDelivery: "native" });

    await f.editStagePrompt("CHANGED BODY");
    const taskC = await f.createTask("Task C", "Different description C", "Acceptance C");
    await f.startTask(taskC.id);
    const third = f.session.creates[2]!.options;
    const prefix = `HOST RULES\nSecond host line\n\n${roleFrame}\n\n`;
    expect(third.systemPrompt).toBe(`${prefix}<stage-instructions>\nCHANGED BODY\n</stage-instructions>`);
    expect(first.systemPrompt!.startsWith(prefix)).toBe(true);
    expect(first.systemPrompt!.slice(prefix.length)).toBe(`<stage-instructions>\n${neutralizedStage}\n</stage-instructions>`);
    expect(third.systemPrompt!.slice(prefix.length)).toBe("<stage-instructions>\nCHANGED BODY\n</stage-instructions>");
  });

  it.each([
    { label: "native", provider: "codex/gpt", delivery: "native" as const },
    { label: "known fallback", provider: "copilot/gpt-4.1", delivery: "prompt_fallback" as const },
    { label: "unknown fallback", provider: "gemini/pro", delivery: "prompt_fallback" as const },
  ])("delivers one 20k shared+local prompt with whitespace/CRLF and MCP off ($label)", async ({ provider, delivery }) => {
    const shared = "  Shared SOP\r\nUse <stage-instructions data-x>raw</stage-instructions>\r\n";
    const localHead = "  Local head\r\n";
    const localTail = "\r\n  tail spaces  ";
    const localLength = 20_001 - composeEffectiveStagePrompt(shared, "L").length;
    const local = `${localHead}${"L".repeat(localLength - localHead.length - localTail.length)}${localTail}`;
    const effective = composeEffectiveStagePrompt(shared, local);
    expect(effective.length).toBe(20_000);
    const neutralizedEffective = effective
      .replace("<stage-instructions data-x>", "[stage-instructions]")
      .replace("</stage-instructions>", "[/stage-instructions]");

    const f = await setup({
      provider,
      hostSystemPrompt: "HOST FALLBACK",
      injectFolioMcp: false,
      role: { name: "Reviewer", systemPrompt: "ROLE FALLBACK BODY" },
      sharedPrompt: shared,
      stagePrompt: local,
    });
    const task = await f.createTask("Boundary 20000");
    const run = await f.startTask(task.id);
    expect(f.session.creates).toHaveLength(1);
    const options = f.session.creates[0]!.options;
    const roleFrame = formatStageRolePrompt("Reviewer", "ROLE FALLBACK BODY");
    const lead = `Task ID: ${task.id}\nTitle: Boundary 20000\n\n${STAGE_FIRST_READ}`;
    if (delivery === "native") {
      expect(options.systemPrompt).toBe(`HOST FALLBACK\n\n${roleFrame}\n\n<stage-instructions>\n${neutralizedEffective}\n</stage-instructions>`);
      expect(options.prompt).toBe(lead);
    } else {
      expect(options.systemPrompt).toBe("HOST FALLBACK");
      expect(options.prompt).toBe(`${lead}\n\n${roleFrame}\n\nStage instructions:\n${effective}`);
      expect(options.prompt).not.toContain("HOST FALLBACK");
      expect(options.prompt!.match(/Stage instructions:/g)).toHaveLength(1);
      expect(options.prompt).toContain("</stage-instructions>");
    }
    expect(Object.keys(options.env ?? {}).sort()).toEqual(["FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
    expect(options.mcpServers).toBeUndefined();
    expect(options.toolPolicy).toBeUndefined();
    expect(options.labels).not.toHaveProperty("folio.mcp");
    expect(JSON.stringify(options)).not.toMatch(/FOLIO_TOKEN|FOLIO_BASE_URL|Bearer|folio_run_/);

    const stage = f.store.workflow.listTaskStages(task.id)[0]!;
    const confirmed = f.store.runs.latestConfirmedStageState({
      taskId: task.id,
      stageIds: [stage.id],
      connectionId: f.connectionId,
      endpointGeneration: run.paseo_endpoint_generation ?? 0,
      agentId: run.paseo_agent_id!,
    });
    expect(confirmed).toEqual({
      prompt: effective,
      taskBodyHash: expect.any(String),
      sharedPromptId: f.sharedTemplate!.id,
      stagePromptDelivery: delivery,
    });
    expect(f.store.runs.latestConfirmedRunSessionState({
      stageRunId: run.id,
      connectionId: f.connectionId,
      endpointGeneration: run.paseo_endpoint_generation ?? 0,
      agentId: run.paseo_agent_id!,
    })).toEqual(confirmed);
    expect(run.pending_stage_prompt ?? null).toBeNull();
    expect(run.pending_stage_prompt_delivery ?? null).toBeNull();
  });

  it.each([
    { provider: "codex/gpt", promptText: "   \r\n\t  ", delivery: "native" as const },
    { provider: "copilot/gpt-4.1", promptText: "", delivery: "prompt_fallback" as const },
    { provider: "gemini/pro", promptText: " \n ", delivery: "prompt_fallback" as const },
  ])("omits blank stage blocks but records the selected channel ($provider)", async ({ provider, promptText, delivery }) => {
    const f = await setup({
      provider,
      hostSystemPrompt: "HOST ONLY",
      injectFolioMcp: false,
      role: null,
      stagePrompt: promptText,
    });
    const task = await f.createTask("Blank stage");
    const run = await f.startTask(task.id);
    const options = f.session.creates[0]!.options;
    expect(options.systemPrompt).toBe("HOST ONLY");
    expect(options.prompt).toBe(`Task ID: ${task.id}\nTitle: Blank stage\n\n${STAGE_FIRST_READ}`);
    expect(options.prompt!.split("\n")).toHaveLength(4);
    expect(options.prompt).not.toContain("Stage instructions:");
    const stage = f.store.workflow.listTaskStages(task.id)[0]!;
    expect(f.store.runs.latestConfirmedStageState({
      taskId: task.id,
      stageIds: [stage.id],
      connectionId: f.connectionId,
      endpointGeneration: run.paseo_endpoint_generation ?? 0,
      agentId: run.paseo_agent_id!,
    })).toEqual({
      prompt: "",
      taskBodyHash: expect.any(String),
      sharedPromptId: null,
      stagePromptDelivery: delivery,
    });
  });
});
describe("stagePromptCompatible", () => {
  it("rejects missing confirmation or unknown legacy channel", () => {
    expect(stagePromptCompatible(null, "", "codex/gpt")).toBe(false);
    expect(stagePromptCompatible({ prompt: "", stagePromptDelivery: null }, "", "codex/gpt")).toBe(false);
  });

  it("allows a confirmed empty record for either delivery channel only while still empty", () => {
    expect(stagePromptCompatible({ prompt: "", stagePromptDelivery: "native" }, "", "gemini/pro")).toBe(true);
    expect(stagePromptCompatible({ prompt: "", stagePromptDelivery: "prompt_fallback" }, "", "codex/gpt")).toBe(true);
    expect(stagePromptCompatible({ prompt: "", stagePromptDelivery: "native" }, "NEW", "codex/gpt")).toBe(false);
    expect(stagePromptCompatible({ prompt: "OLD", stagePromptDelivery: "native" }, "", "codex/gpt")).toBe(false);
  });

  it("requires native delivery on both sides and exact record hash for nonempty prompts", () => {
    const confirmed = { prompt: "Line 1\r\nLine 2", stagePromptDelivery: "native" as const };
    expect(stagePromptCompatible(confirmed, confirmed.prompt, "codex/gpt")).toBe(true);
    expect(stagePromptHash(confirmed.prompt)).toBe(stagePromptHash(confirmed.prompt));
    expect(stagePromptCompatible(confirmed, "Line 1\r\nLine 2 ", "codex/gpt")).toBe(false);
    expect(stagePromptCompatible(confirmed, "Line 1\r\nLine 2", "gemini/pro")).toBe(false);
    expect(stagePromptCompatible({ prompt: "SAME", stagePromptDelivery: "prompt_fallback" }, "SAME", "codex/gpt")).toBe(false);
    expect(stagePromptCompatible({ prompt: "SAME", stagePromptDelivery: "prompt_fallback" }, "SAME", "copilot/gpt-4.1")).toBe(false);
  });
});
