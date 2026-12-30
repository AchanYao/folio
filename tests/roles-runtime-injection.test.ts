import { afterEach, describe, expect, it } from "vitest";
import { rolePromptHash } from "../server/roles.js";
import type { RoleDto } from "../shared/dto/role.js";
import { formatStageRolePrompt } from "../shared/system-prompt-support.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string; passphrase: string; session: FakeSession }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow state");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function setup(options?: {
  hostSystemPrompt?: string;
  injectFolioMcp?: boolean;
  providerSwitchSupported?: boolean;
}) {
  const session = new FakeSession();
  session.holdWaits = true;
  if (options?.providerSwitchSupported) {
    session.providerSwitchSupported = true;
    session.providerSwitchScript = ["accept"];
  }
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const human = (pathname: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${pathname}`, body);
    return desk.app.request(`http://localhost/api${pathname}`, authed(auth, {
      method,
      headers: { "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  if (options?.hostSystemPrompt !== undefined || options?.injectFolioMcp !== undefined) {
    const res = await human(`/connections/${connectionId}`, "PATCH", {
      ...(options.hostSystemPrompt !== undefined ? { systemPrompt: options.hostSystemPrompt } : {}),
      ...(options.injectFolioMcp !== undefined ? { injectFolioMcp: options.injectFolioMcp } : {}),
    });
    expect(res.status).toBe(200);
  }
  const projectId = ((await (await human("/projects", "POST", {
    name: "Runtime Proj",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json()) as { project: { id: string } }).project.id;
  return { ...desk, auth, connectionId, projectId, human };
}

describe("role runtime systemPrompt injection, fallback, 429 matrix, and agent reuse", () => {
  it("composes Host -> Role natively for whitelisted providers and keeps unbound stages unchanged", async () => {
    const desk = await setup({ hostSystemPrompt: "HOST RULES" });
    const role = ((await (await desk.human("/roles", "POST", {
      name: "Implementer",
      systemPrompt: "ROLE RULES",
    })).json()) as { role: RoleDto }).role;

    const tpl = ((await (await desk.human("/templates", "POST", {
      name: "Native Flow",
      catalogConnectionId: desk.connectionId,
      stages: [
        { name: "Bound", kind: "agent", roleId: role.id, promptTemplate: "Stage A body", modelCandidates: [{ provider: "claude/sonnet" }] },
        { name: "Unbound", kind: "agent", promptTemplate: "Stage B body", modelCandidates: [{ provider: "codex/gpt" }] },
      ],
    })).json()) as { template: { id: string } }).template;

    const task = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "Native Composition", templateId: tpl.id })).json()) as { task: { id: string } }).task;
    expect((await desk.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);

    expect(desk.session.creates).toHaveLength(1);
    const firstCreate = desk.session.creates[0]!.options;
    const expectedFrame = formatStageRolePrompt("Implementer", "ROLE RULES");
    expect(firstCreate.systemPrompt).toBe(`HOST RULES\n\n${expectedFrame}\n\n<stage-instructions>\nStage A body\n</stage-instructions>`);
    expect(firstCreate.systemPrompt).not.toContain(role.id);
    expect(firstCreate.prompt).toContain(`Task ID: ${task.id}\nTitle: Native Composition\n\n`);
    expect(firstCreate.prompt).not.toContain("Stage A body");
    expect(firstCreate.prompt).not.toContain("Stage instructions:");
    expect(firstCreate.prompt).not.toContain("Role instructions:");
    expect(firstCreate.prompt).not.toContain("<stage-role");
    expect(firstCreate.prompt).not.toContain("ROLE RULES");

    const run1 = desk.store.runs.listStageRuns(task.id)[0]!;
    expect(run1).toMatchObject({
      role_id: role.id,
      role_name: "Implementer",
      role_version: 0,
      role_prompt_hash: rolePromptHash("ROLE RULES"),
      role_prompt_delivery: "native",
    });

    // Advance to unbound stage -> systemPrompt has only host prompt, snapshot cols null
    await desk.engine.deliverStage(task.id, run1.id, { kind: "human", name: "Owner" }, { summary: "done 1" });
    await desk.bridge.drain();
    expect(desk.session.creates).toHaveLength(2);
    expect(desk.session.creates[1]!.options.systemPrompt).toBe("HOST RULES\n\n<stage-instructions>\nStage B body\n</stage-instructions>");
    const run2 = desk.store.runs.listStageRuns(task.id).find((r) => r.id !== run1.id)!;
    expect(run2.role_id).toBeNull();
    expect(run2.role_prompt_delivery).toBeNull();
  });

  it("falls back cleanly to startupPrompt on non-native providers without moving hostPrompt or leaking into activity/confirmations", async () => {
    const desk = await setup({ hostSystemPrompt: "HOST ONLY", injectFolioMcp: false });
    const chineseRolePrompt = "你是独立代码审查员，只做只读检查。";
    const role = ((await (await desk.human("/roles", "POST", {
      name: "Reviewer",
      systemPrompt: chineseRolePrompt,
    })).json()) as { role: RoleDto }).role;

    const tpl = ((await (await desk.human("/templates", "POST", {
      name: "Fallback Flow",
      catalogConnectionId: desk.connectionId,
      stages: [
        { name: "Review", kind: "agent", roleId: role.id, promptTemplate: "Check diff carefully.", modelCandidates: [{ provider: "copilot/gpt-4.1" }] },
      ],
    })).json()) as { template: { id: string } }).template;

    const task = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "Fallback Task", templateId: tpl.id })).json()) as { task: { id: string } }).task;
    expect((await desk.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);

    expect(desk.session.creates).toHaveLength(1);
    const createOpts = desk.session.creates[0]!.options;
    // Host prompt stays in systemPrompt alone; never copied into prompt
    expect(createOpts.systemPrompt).toBe("HOST ONLY");
    expect(createOpts.prompt).not.toContain("HOST ONLY");
    // Role prompt uses the shared closed frame between first-read instruction and Stage instructions
    const expectedFrame = formatStageRolePrompt("Reviewer", chineseRolePrompt);
    expect(createOpts.prompt).not.toContain("Role instructions:");
    expect(createOpts.prompt).not.toContain(role.id);
    const roleIdx = createOpts.prompt.indexOf(expectedFrame);
    const stageIdx = createOpts.prompt.indexOf("Stage instructions:\nCheck diff carefully.");
    expect(roleIdx).toBeGreaterThan(0);
    expect(stageIdx).toBeGreaterThan(roleIdx);
    // §86.1 non-injected framing has zero auth/MCP sermon phrases
    expect(createOpts.prompt).not.toMatch(/FOLIO_TOKEN|FOLIO_BASE_URL|Bearer|mcpServers/i);

    const run = desk.store.runs.listStageRuns(task.id)[0]!;
    expect(run).toMatchObject({
      role_id: role.id,
      role_name: "Reviewer",
      role_version: 0,
      role_prompt_hash: rolePromptHash(chineseRolePrompt),
      role_prompt_delivery: "prompt_fallback",
    });

    // Activity records fallback event without leaking systemPrompt content
    const activities = desk.store.db.prepare("SELECT kind, body FROM activity WHERE task_id = ?").all(task.id) as Array<{ kind: string; body: string }>;
    const fallbackActivity = activities.find((a) => a.kind === "role_prompt_fallback");
    expect(fallbackActivity).toBeTruthy();
    expect(fallbackActivity!.body).not.toContain(chineseRolePrompt);

    // stage_prompt_confirmations & pending_stage_prompt track only stage.prompt_template (never role systemPrompt)
    expect(run.pending_stage_prompt ?? "").not.toContain(chineseRolePrompt);
    const confirmations = desk.store.db.prepare("SELECT prompt FROM stage_prompt_confirmations WHERE task_id = ?").all(task.id) as Array<{ prompt: string }>;
    expect(confirmations.every((row) => !row.prompt.includes(chineseRolePrompt))).toBe(true);
  });

  it("fails closed without creating a Paseo agent when a reopened completed task references a deleted role", async () => {
    const desk = await setup();
    const role = ((await (await desk.human("/roles", "POST", {
      name: "Temp Role",
      systemPrompt: "TEMP_PROMPT",
    })).json()) as { role: RoleDto }).role;

    const tpl = ((await (await desk.human("/templates", "POST", {
      name: "Reopen Flow",
      catalogConnectionId: desk.connectionId,
      stages: [
        { name: "Work", kind: "agent", roleId: role.id, autoAdvance: true, modelCandidates: [{ provider: "codex/gpt" }] },
      ],
    })).json()) as { template: { id: string } }).template;

    const task = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "Reopen Task", templateId: tpl.id })).json()) as { task: { id: string } }).task;
    expect((await desk.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    const run1 = desk.store.runs.listStageRuns(task.id)[0]!;
    await desk.engine.deliverStage(task.id, run1.id, { kind: "human", name: "Owner" }, { summary: "completed" });
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(task.id)?.status).toBe("done");

    // Unbind template then delete role (completed task does not block deletion)
    const tplDetail = ((await (await desk.human(`/templates/${tpl.id}`, "GET")).json()) as { template: { stages: Array<{ id: string }> } }).template;
    expect((await desk.human(`/templates/${tpl.id}`, "PATCH", {
      stages: [{ id: tplDetail.stages[0]!.id, name: "Work", kind: "agent", roleId: null, autoAdvance: true, modelCandidates: [{ provider: "codex/gpt" }] }],
    })).status).toBe(200);
    expect((await desk.human(`/roles/${role.id}`, "DELETE")).status).toBe(200);

    // Reopen / reject back to stage whose role was deleted -> fails closed, zero new createAgent call
    const createsBefore = desk.session.creates.length;
    const stageId = desk.store.workflow.listTaskStages(task.id)[0]!.id;
    const expectedRunId = desk.store.tasks.getTask(task.id)!.current_run_id;
    await desk.engine.rejectStage(task.id, stageId, { kind: "human", name: "Owner" }, { reason: "reopen check", expectedRunId });
    await desk.bridge.drain();

    expect(desk.session.creates.length).toBe(createsBefore);
    const latestRun = desk.store.runs.listStageRuns(task.id).at(-1)!;
    expect(latestRun.status).toBe("error");
    expect(latestRun.error).toBeTruthy();
  });

  it.each([
    { label: "native -> native allows continue", providers: ["codex/a", "claude/b"], expectContinue: true, expectedDelivery: "native" },
    { label: "native -> fallback forces respawn", providers: ["codex/a", "copilot/b"], expectContinue: false, expectedDelivery: "prompt_fallback" },
    { label: "fallback -> native forces respawn", providers: ["copilot/a", "codex/b"], expectContinue: false, expectedDelivery: "native" },
    { label: "fallback -> fallback forces respawn", providers: ["copilot/a", "cursor/b"], expectContinue: false, expectedDelivery: "prompt_fallback" },
  ] as const)("429 cross-provider matrix: $label", async ({ providers, expectContinue, expectedDelivery }) => {
    const desk = await setup({ providerSwitchSupported: true });
    const role = ((await (await desk.human("/roles", "POST", {
      name: "Switch Role",
      systemPrompt: "SWITCH_ROLE_PROMPT",
    })).json()) as { role: RoleDto }).role;

    const tpl = ((await (await desk.human("/templates", "POST", {
      name: "Matrix Flow",
      catalogConnectionId: desk.connectionId,
      stages: [{
        name: "Execute",
        kind: "agent",
        roleId: role.id,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
      }],
    })).json()) as { template: { id: string } }).template;

    const task = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "Matrix Task", templateId: tpl.id })).json()) as { task: { id: string } }).task;
    bindTaskSnapshot(desk.store, task.id, tpl.id);
    expect((await desk.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);
    expect(desk.session.creates).toHaveLength(1);

    const agentId = desk.session.creates[0]!.agentId;
    desk.session.agents = desk.session.agents.map((agent) => agent.id === agentId
      ? { ...agent, status: "error", activeTurn: null, lastError: "429 Too Many Requests: rate limit exceeded" } : agent);

    // Trigger 429 rate limit to switch to second provider
    desk.session.releaseWait({ status: "error", error: "429 Too Many Requests: rate limit exceeded", lastMessage: null });
    await until(() => (desk.store.runs.listStageRuns(task.id)[0]?.candidate_index ?? 0) === 1);

    const run = desk.store.runs.listStageRuns(task.id)[0]!;
    if (expectContinue) {
      expect(desk.session.providerSwitches).toHaveLength(1);
      expect(desk.session.creates).toHaveLength(1);
    } else {
      expect(desk.session.providerSwitches).toHaveLength(0);
      expect(desk.session.creates).toHaveLength(2);
    }
    expect(run.role_prompt_delivery).toBe(expectedDelivery);
  });

  it("governs stage agent reuse across metadata edits, prompt edits, fallback runs, and final-tx TOCTOU", async () => {
    const desk = await setup();
    const role = ((await (await desk.human("/roles", "POST", {
      name: "Reusable Role",
      description: "v0 desc",
      systemPrompt: "REUSE_PROMPT_V0",
    })).json()) as { role: RoleDto }).role;

    const tpl = ((await (await desk.human("/templates", "POST", {
      name: "Reuse Flow",
      catalogConnectionId: desk.connectionId,
      reuseStageAgent: true,
      stages: [
        { name: "Work", kind: "agent", roleId: role.id, modelCandidates: [{ provider: "codex/gpt" }] },
        { name: "Review", kind: "human_only" },
      ],
    })).json()) as { template: { id: string } }).template;

    const task = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "Reuse Task", templateId: tpl.id })).json()) as { task: { id: string } }).task;
    const humanActor = { kind: "human", name: "Owner" } as const;
    await desk.engine.startWorkflow(task.id, humanActor);
    const run1 = desk.store.runs.getStageRun(desk.store.tasks.getTask(task.id)!.current_run_id!)!;
    const agentId = run1.paseo_agent_id!;
    desk.session.agents = desk.session.agents.map((agent) => agent.id === agentId ? { ...agent, status: "idle" } : agent);
    await desk.engine.deliverStage(task.id, run1.id, humanActor, { summary: "attempt 1" });
    await desk.bridge.drain();

    // 1. Metadata-only edit (name/description) preserves reuse and inherits snapshot cols
    expect((await desk.human(`/roles/${role.id}`, "PATCH", {
      version: 0,
      name: "Reusable Role Renamed",
      description: "v1 desc",
    })).status).toBe(200);
    await desk.engine.rejectStage(task.id, run1.task_stage_id, humanActor, {
      reason: "retry after rename",
      expectedRunId: desk.store.tasks.getTask(task.id)!.current_run_id!,
    });
    await desk.bridge.drain();
    const run2 = desk.store.runs.getStageRun(desk.store.tasks.getTask(task.id)!.current_run_id!)!;
    expect(run2.paseo_agent_id).toBe(agentId);
    expect(desk.session.creates).toHaveLength(1);
    expect(desk.session.sends).toHaveLength(1);
    expect(run2).toMatchObject({
      role_id: role.id,
      role_prompt_hash: rolePromptHash("REUSE_PROMPT_V0"),
      role_prompt_delivery: "native",
    });

    // Deliver attempt 2, then mutate systemPrompt during refreshGate (final-tx TOCTOU) -> must skip reuse & spawn fresh agent cleanly
    await desk.engine.deliverStage(task.id, run2.id, humanActor, { summary: "attempt 2" });
    await desk.bridge.drain();
    let releaseGate!: () => void;
    desk.session.refreshGate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const rejectPromise = desk.engine.rejectStage(task.id, run1.task_stage_id, humanActor, {
      reason: "retry with concurrent prompt edit",
      expectedRunId: desk.store.tasks.getTask(task.id)!.current_run_id!,
    });
    // Wait until inspectLive enters refreshGate, then update role systemPrompt before final tx
    await until(() => desk.session.refreshCalls > 0);
    expect((await desk.human(`/roles/${role.id}`, "PATCH", {
      version: 1,
      systemPrompt: "REUSE_PROMPT_V2_CHANGED",
    })).status).toBe(200);
    desk.session.refreshGate = null;
    releaseGate();
    await rejectPromise;
    await desk.bridge.drain();

    const run3 = desk.store.runs.getStageRun(desk.store.tasks.getTask(task.id)!.current_run_id!)!;
    expect(desk.session.creates).toHaveLength(2);
    expect(run3.paseo_agent_id).not.toBe(agentId);
    expect(run3.role_prompt_hash).toBe(rolePromptHash("REUSE_PROMPT_V2_CHANGED"));
    expect(desk.session.creates[1]!.options.systemPrompt).toBe(
      formatStageRolePrompt("Reusable Role Renamed", "REUSE_PROMPT_V2_CHANGED"),
    );

    // 3. Fallback run never reuses
    const tplFallback = ((await (await desk.human("/templates", "POST", {
      name: "Fallback No Reuse",
      catalogConnectionId: desk.connectionId,
      reuseStageAgent: true,
      stages: [
        { name: "Work", kind: "agent", roleId: role.id, modelCandidates: [{ provider: "copilot/gpt-4.1" }] },
        { name: "Review", kind: "human_only" },
      ],
    })).json()) as { template: { id: string } }).template;
    const taskFb = ((await (await desk.human("/tasks", "POST", { projectId: desk.projectId, title: "FB Reuse", templateId: tplFallback.id })).json()) as { task: { id: string } }).task;
    await desk.engine.startWorkflow(taskFb.id, humanActor);
    const fbRun1 = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskFb.id)!.current_run_id!)!;
    desk.session.agents = desk.session.agents.map((agent) => agent.id === fbRun1.paseo_agent_id ? { ...agent, status: "idle" } : agent);
    await desk.engine.deliverStage(taskFb.id, fbRun1.id, humanActor, { summary: "fb 1" });
    await desk.bridge.drain();
    const createsBeforeFbReject = desk.session.creates.length;
    await desk.engine.rejectStage(taskFb.id, fbRun1.task_stage_id, humanActor, {
      reason: "fb retry",
      expectedRunId: desk.store.tasks.getTask(taskFb.id)!.current_run_id!,
    });
    await desk.bridge.drain();
    expect(desk.session.creates.length).toBe(createsBeforeFbReject + 1);
  });
});
