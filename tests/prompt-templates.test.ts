import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { composeEffectiveStagePrompt } from "../shared/stage-prompt.js";
import type { PromptTemplateDto } from "../shared/dto/prompt-template.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import { FolioStore } from "../server/store/index.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Awaited<ReturnType<typeof boot>>[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const owner = { kind: "human", name: "Owner" } as const;
const stage = { name: "Execute", kind: "agent", provider: "codex/gpt" };
const combined = (shared: string, local: string) => `Shared procedure:\n${shared}\n\nStage-specific instructions:\n${local}`;

async function setup(session?: FakeSession) {
  const desk = await boot({ session });
  opened.push(desk);
  desk.session.holdWaits = true;
  const auth = await login(desk.app, desk.passphrase);
  const connection = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connection);
  const human = (url: string, method = "GET", body?: unknown) => desk.app.request(`http://localhost/api${url}`, authed(auth, { method, body: body === undefined ? undefined : JSON.stringify(body) }));
  const rest = (token: string, url: string, method = "GET", body?: unknown) => desk.app.request(`http://localhost/api/agent/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const mcp = async (token: string, name: string, args: object) => {
    const body = await json(await rest(token, "/mcp", "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), 200);
    return JSON.parse(body.result.content[0].text);
  };
  const token = async (fields: object) => (await json(await human("/tokens", "POST", fields), 201)).secret as string;
  const admin = await token({ name: "Prompt admin" });
  const project = (await json(await human("/projects", "POST", { name: "Procedures", defaultConnectionId: connection, defaultCwd: "/repo" }), 201)).project.id as string;
  const prompt = async (name: string, content: string) => (await json(await human("/prompt-templates", "POST", { name, content }), 201)).promptTemplate as PromptTemplateDto;
  const workflow = async (name: string, stages: object[], reuseStageAgent = true) => (await json(await human("/templates", "POST", { name, catalogConnectionId: connection, stages, reuseStageAgent }), 201)).template as WorkflowTemplateDto;
  const start = async (templateId: string) => {
    const { task } = await json(await human("/tasks", "POST", { title: "Run procedure", projectId: project, templateId }), 201);
    await json(await human(`/tasks/${task.id}/start`, "POST", {}), 200);
    return task.id as string;
  };
  return { ...desk, human, rest, mcp, admin, token, prompt, workflow, project, connection, start };
}

async function json(response: Response, status: number) {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body;
}

it("preserves original whitespace and uses neither composition header for a single nonblank source", () => {
  const shared = "  SOP\n    nested\n";
  const local = "\n  project\n";
  expect(composeEffectiveStagePrompt(undefined, local)).toBe(local);
  expect(composeEffectiveStagePrompt(" \n", local)).toBe(local);
  expect(composeEffectiveStagePrompt(shared, " \n")).toBe(shared);
  expect(composeEffectiveStagePrompt(shared, local)).toBe(combined(shared, local));
});

it("redacts reusable prompt snapshots on agent reads without changing dispatch or omission", async () => {
  const f = await setup();
  const secret = "synthetic-rotated-connection-credential";
  const p = await f.prompt(`Procedure ${secret}`, `Shared ${secret}`);
  const w = await f.workflow("Prompt snapshot redaction", [{ ...stage, sharedPromptId: p.id, promptTemplate: `Local ${secret}` }]);
  const taskId = await f.start(w.id);
  const runId = f.store.tasks.getTask(taskId)!.current_run_id!;
  const runToken = bindRunToken(f.store, runId);
  const prompt = combined(p.content, `Local ${secret}`);
  expect(f.session.creates[0]?.options.prompt).not.toContain(prompt);
  expect(f.session.creates[0]?.options.systemPrompt).toContain(prompt);
  f.secrets.set(f.connection, secret);

  const stageContext = await json(await f.rest(runToken, `/tasks/${taskId}/context?mode=stage`), 200);
  expect(stageContext.currentStage).toMatchObject({ sharedPromptId: p.id, promptTemplateInPrompt: true, promptTemplateLength: prompt.length });
  expect(stageContext.currentStage).not.toHaveProperty("promptTemplate");
  expect(JSON.stringify(stageContext)).not.toContain(secret);

  const reopened = await f.mcp(runToken, "get_task_context", { taskId, mode: "stage", includeOmitted: true });
  expect(reopened.currentStage.promptTemplate).toBe(combined("Shared [REDACTED]", "Local [REDACTED]"));
  expect(reopened.currentRun).toMatchObject({ sharedPromptId: p.id, sharedPromptName: "Procedure [REDACTED]", sharedPromptVersion: 0 });
  expect(JSON.stringify(reopened)).not.toContain(secret);

  const full = await json(await f.rest(runToken, `/tasks/${taskId}/context?mode=full`), 200);
  expect(full.stages[0]).toMatchObject({ promptTemplate: "Local [REDACTED]", sharedPromptContent: "Shared [REDACTED]" });
  expect(JSON.stringify(full)).not.toContain(secret);
  const history = await f.mcp(runToken, "get_stage_runs", { taskId, runId, full: true });
  expect(history.run).toMatchObject({ id: runId, sharedPromptId: p.id, sharedPromptName: "Procedure [REDACTED]" });

  const peerId = await f.start(w.id);
  await json(await f.rest(f.admin, `/tasks/${taskId}/links`, "POST", { targetTaskId: peerId, relation: "relates_to" }), 201);
  for (const mode of [undefined, "full"]) {
    const args = { taskId, linkedTaskId: peerId, ...(mode ? { mode } : {}) };
    const suffix = mode ? "?mode=full" : "";
    const linkedRest = await json(await f.rest(runToken, `/tasks/${taskId}/linked/${peerId}${suffix}`), 200);
    const linkedMcp = await f.mcp(runToken, "get_linked_task", args);
    for (const linked of [linkedRest, linkedMcp]) {
      expect(linked.stages[0]).toMatchObject({ sharedPromptId: p.id, sharedPromptName: "Procedure [REDACTED]", promptTemplate: "Local [REDACTED]" });
      expect(linked.stages[0]).not.toHaveProperty("sharedPromptContent");
      expect(JSON.stringify(linked)).not.toContain(secret);
    }
  }
});

it("checks the exact combined limit in both directions, preserves failed writes, and caps the catalog", async () => {
  const f = await setup();
  const name = "  Shared checklist  ";
  const shared = "  preserve whitespace \n";
  const p = await f.prompt(name, shared);
  expect(p).toMatchObject({ name: "Shared checklist", content: shared, version: 0 });
  expect((await json(await f.human("/prompt-templates", "POST", { name: "shared CHECKLIST", content: "other" }), 409)).error.code).toBe("duplicate_prompt_template");
  const url = `/prompt-templates/${p.id}`;
  await json(await f.human(url, "PATCH", { content: "missing optimistic version" }), 400);
  const local = "L".repeat(20_001 - combined(shared, "L").length);
  const bound = { ...stage, sharedPromptId: p.id, promptTemplate: local };
  const w = await f.workflow("Exact fit", [bound]);
  const before = f.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs").get();
  const changed = await json(await f.human(url, "PATCH", { content: `${shared}x`, version: 0 }), 400);
  expect(changed.error).toMatchObject({ code: "prompt_too_long", details: { conflicts: [{ templateId: w.id, combinedLength: 20_001, maxLength: 20_000 }], omittedCount: 0 } });
  const stageChange = await json(await f.human(`/templates/${w.id}`, "PATCH", { version: w.version, stages: [{ ...bound, id: w.stages[0]!.id, promptTemplate: `${local}x` }] }), 400);
  expect(stageChange.error.code).toBe("prompt_too_long");
  expect(f.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs").get()).toEqual(before);
  expect((await json(await f.human(url), 200)).promptTemplate).toMatchObject({ content: shared, version: 0 });
  expect((await json(await f.human(url, "PATCH", { description: "new", version: 0 }), 200)).promptTemplate.version).toBe(1);
  expect((await json(await f.human(url, "PATCH", { content: "stale", version: 0 }), 409)).error.details.version).toBe(1);
  for (const kind of ["human_only", "delay"]) {
    const response = await json(await f.human("/templates", "POST", { name: kind, stages: [{ kind, name: kind, sharedPromptId: p.id }] }), 400);
    expect(response.error.message).toContain("代理阶段");
  }
  const missing = await json(await f.human("/templates", "POST", { name: "Missing", catalogConnectionId: f.connection, stages: [{ ...bound, sharedPromptId: "ptpl_missing" }] }), 400);
  expect(missing.error.code).toBe("bad_prompt_template");
  f.store.transaction(() => {
    const insert = f.store.db.prepare(`INSERT INTO prompt_templates (id, name, name_key, content, created_at, updated_at) VALUES (?, ?, ?, 'Seed fixture', '2026-12-01', '2026-12-01')`);
    for (let i = 1; i < 200; i++) insert.run(`ptpl_seed_${i}`, `Seed ${i}`, `seed ${i}`);
  });
  expect((await json(await f.human("/prompt-templates", "POST", { name: "Over the limit", content: "no" }), 400)).error.code).toBe("prompt_template_limit");
});

it("rejects the reported 25,000-space template without writes and permits a bound 20,000-character blank prompt to unbind", async () => {
  const f = await setup();
  const p = await f.prompt("Short SOP", "Short SOP");
  const bound = { ...stage, sharedPromptId: p.id };
  const whitespace = " ".repeat(25_000);
  const auditCount = f.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs");
  const before = auditCount.get();
  const response = await f.human("/templates", "POST", { name: "Rejected whitespace", catalogConnectionId: f.connection, stages: [{ ...bound, promptTemplate: whitespace }] });
  expect((await json(response, 400)).error.code).toBe("bad_field");
  expect(f.store.templates.listWorkflowTemplates().some((row) => row.name === "Rejected whitespace")).toBe(false);
  expect(auditCount.get()).toEqual(before);

  const exact = " \t".repeat(10_000);
  const w = await f.workflow("Whitespace fits", [{ ...bound, promptTemplate: exact }]);
  expect(w.stages[0]?.promptTemplate).toBe(exact);
  const taskId = await f.start(w.id);
  const active = f.store.tasks.getTask(taskId)!;
  const stageId = active.current_stage_id!;
  const patch = (fields: object) => f.rest(f.admin, `/tasks/${taskId}/workflow/patch`, "POST", {
    expectedRunId: active.current_run_id, expectedStageId: stageId, reason: "Test binding round trip", ops: [{ op: "update_stage", stageId, fields }],
  });
  const saved = f.store.workflow.getTaskStage(stageId);
  expect(saved).toMatchObject({ prompt_template: exact, shared_prompt_id: p.id, shared_prompt_content: p.content });
  expect((await json(await patch({ promptTemplate: "\u00a0".repeat(20_001) }), 400)).error.code).toBe("bad_field");
  expect(() => f.store.workflow.updateActiveStagePrompt(taskId, stageId, whitespace, "2026-12-27T00:00:00Z"))
    .toThrow(expect.objectContaining({ status: 400, code: "bad_field" }));
  expect(f.store.workflow.getTaskStage(stageId)).toEqual(saved);
  await json(await patch({ sharedPromptId: null }), 200);
  expect(f.store.workflow.getTaskStage(stageId)).toMatchObject({ prompt_template: exact, shared_prompt_id: null, shared_prompt_content: null });
  expect(() => f.store.workflow.updateActiveStagePrompt(taskId, stageId, whitespace, "2026-12-27T00:00:00Z"))
    .toThrow(expect.objectContaining({ status: 400, code: "bad_field" }));
  await json(await patch({ sharedPromptId: p.id }), 200);
  expect(f.store.workflow.getTaskStage(stageId)).toMatchObject({ prompt_template: exact, shared_prompt_id: p.id, shared_prompt_content: p.content });
});

it("keeps the task idle when an oversized local prompt arrives through a custom start or a stored template", async () => {
  const f = await setup();
  const p = await f.prompt("Start validation", "Shared procedure");
  const w = await f.workflow("Start from stored fixture", [{ ...stage, sharedPromptId: p.id }]);
  const raw = " ".repeat(20_001);
  const { task } = await json(await f.human("/tasks", "POST", { title: "Start guards", projectId: f.project, templateId: w.id }), 201);
  const start = (body: object) => f.rest(f.admin, `/tasks/${task.id}/start`, "POST", body);
  expect((await json(await start({ stages: [{ ...stage, sharedPromptId: p.id, promptTemplate: raw }] }), 400)).error.code).toBe("bad_field");
  expect((await json(await start({ stagePatches: [{ op: "update_stage", stageId: w.stages[0]!.id, fields: { promptTemplate: raw } }] }), 400)).error.code).toBe("bad_field");

  // A row admitted by the previous version must not seed another task snapshot.
  f.store.db.prepare("UPDATE workflow_stages SET prompt_template = ? WHERE id = ?").run(raw, w.stages[0]!.id);
  expect((await json(await start({}), 400)).error.code).toBe("bad_field");
  expect(f.store.tasks.getTask(task.id)).toMatchObject({ workflow_state: "idle", current_run_id: null });
  expect(f.store.workflow.listTaskStages(task.id)).toEqual([]);
  expect(f.session.creates).toEqual([]);
});

it("freezes the original SOP, previews and revalidates migration, deduplicates reuse, and creates a new session after unbinding", async () => {
  const f = await setup();
  const p = await f.prompt("Shared SOP", "  First version\n");
  const promptPath = `/prompt-templates/${p.id}`;
  const local = "  Project addendum\n";
  const w = await f.workflow("Reused workflow", [{ ...stage, sharedPromptId: p.id, promptTemplate: local }]);
  const task = await f.start(w.id);
  const current = () => f.store.runs.getStageRun(f.store.tasks.getTask(task)!.current_run_id!)!;
  const rerun = async () => {
    const run = current();
    await f.engine.rejectStage(task, run.task_stage_id, owner, { reason: "Retry", expectedRunId: run.id });
    await f.bridge.drain();
  };
  const oldRunId = current().id;
  expect(f.session.creates.at(-1)?.options.prompt).not.toContain(combined(p.content, local));
  expect(f.session.creates.at(-1)?.options.systemPrompt).toContain(combined(p.content, local));
  expect(current().shared_prompt_version).toBe(0);
  await json(await f.human(promptPath, "PATCH", { version: 0, content: "Second version" }), 200);
  const preview = async () => json(await f.human(`/tasks/${task}/template-migration/preview`, "POST", {}), 200);
  const migrate = (planToken: string) => f.human(`/tasks/${task}/template-migration`, "POST", { planToken });
  const first = await preview();
  expect(first.stageDiff[0].promptDiff).toMatchObject({ before: combined(p.content, local), after: combined("Second version", local), beforeShared: { sharedPromptVersion: 0 }, afterShared: { sharedPromptVersion: 1 } });
  await json(await f.human(promptPath, "PATCH", { version: 1, content: "Third version" }), 200);
  expect((await json(await migrate(first.planToken), 409)).error.code).toBe("migration_stale_plan");
  await rerun();
  expect(f.session.sends.at(-1)?.text).not.toContain("Stage instructions:");
  expect(current().shared_prompt_version).toBe(0);
  await json(await migrate((await preview()).planToken), 200);
  const alive = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage`), 200);
  expect(alive.currentStage).toMatchObject({ promptTemplateInPrompt: true, sharedPromptVersion: 0 });
  const historical = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage&runId=${oldRunId}&includeOmitted=true`), 200);
  expect(historical.currentStage).toMatchObject({ promptTemplate: combined(p.content, local), sharedPromptVersion: 0 });
  const createsBeforeMigrationReentry = f.session.creates.length;
  const sendsBeforeMigrationReentry = f.session.sends.length;
  await rerun();
  expect(f.session.creates).toHaveLength(createsBeforeMigrationReentry + 1);
  expect(f.session.sends).toHaveLength(sendsBeforeMigrationReentry);
  expect(f.session.creates.at(-1)?.options.systemPrompt).toContain(combined("Third version", local));
  expect(current().shared_prompt_version).toBe(2);
  const newTask = await f.start(w.id);
  expect(f.store.workflow.listTaskStages(newTask)[0]!.shared_prompt_version).toBe(2);
  await json(await f.human(`/templates/${w.id}`, "PATCH", { version: w.version, stages: [{ ...stage, id: w.stages[0]!.id, sharedPromptId: null, promptTemplate: "" }] }), 200);
  const references = await json(await f.human(`${promptPath}/references`), 200);
  expect(references.workflowStages).toEqual([]);
  expect(references.openTaskStages.map((row: { taskId: string }) => row.taskId)).toEqual(expect.arrayContaining([task, newTask]));
  await json(await f.human(promptPath, "DELETE"), 200);
  await json(await migrate((await preview()).planToken), 200);
  const previousAgent = current().paseo_agent_id;
  const sends = f.session.sends.length;
  await rerun();
  expect(current().paseo_agent_id).not.toBe(previousAgent);
  expect(f.session.sends).toHaveLength(sends);
  expect(f.session.creates.at(-1)?.options.prompt).not.toContain("Stage instructions:");
  const frozenTask = f.store.tasks.getTask(newTask)!;
  await f.engine.rejectStage(newTask, frozenTask.current_stage_id!, owner, { reason: "Retry after source deletion", expectedRunId: frozenTask.current_run_id });
  await f.bridge.drain();
  expect(f.store.workflow.listTaskStages(newTask)[0]!.shared_prompt_content).toBe("Third version");
});

it("uses the task snapshot and the same version metadata when quota failure recreates an agent", async () => {
  const f = await setup();
  const p = await f.prompt("Respawn procedure", "Original quota procedure");
  const w = await f.workflow("Fallback", [{ ...stage, sharedPromptId: p.id, promptTemplate: "Local rules", modelCandidates: [{ provider: "antigravity/claude" }, { provider: "gemini/pro" }] }], false);
  const task = await f.start(w.id);
  await json(await f.human(`/prompt-templates/${p.id}`, "PATCH", { version: 0, content: "New catalog-only checklist" }), 200);
  f.session.agents = f.session.agents.map((agent) => ({ ...agent, status: "error", activeTurn: null }));
  f.session.releaseWait({ status: "error", error: "Third-party quota reached. Please switch to Gemini models.", lastMessage: null });
  await vi.waitFor(() => expect(f.session.creates.length).toBe(2));
  expect(f.session.creates[1]?.options.prompt).toContain(combined(p.content, "Local rules"));
  expect(f.session.creates[1]?.options.prompt).not.toContain("New catalog-only checklist");
  const ctx = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage`), 200);
  expect(ctx.currentRun).toMatchObject({ sharedPromptName: p.name, sharedPromptVersion: 0 });
  expect(ctx.currentStage).toMatchObject({ sharedPromptVersion: 0, promptTemplateInPrompt: true });
});

it("keeps the confirmed shared snapshot after a rejected replacement and does not reuse the stale session after unbinding", async () => {
  const f = await setup();
  const p = await f.prompt("Original shared name", "Previously confirmed SOP");
  const fields = { ...stage, modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/other" }] };
  const w = await f.workflow("Shared SOP reuse then fallback", [{ ...fields, sharedPromptId: p.id }]);
  const task = await f.start(w.id);
  const current = () => f.store.runs.getStageRun(f.store.tasks.getTask(task)!.current_run_id!)!;
  const agentId = current().paseo_agent_id!;
  const migrate = async () => {
    const plan = await json(await f.human(`/tasks/${task}/template-migration/preview`, "POST", {}), 200);
    await json(await f.human(`/tasks/${task}/template-migration`, "POST", { planToken: plan.planToken }), 200);
  };
  const rerun = async () => {
    const run = current();
    await f.engine.rejectStage(task, run.task_stage_id, owner, { reason: "Retry", expectedRunId: run.id });
    await f.bridge.drain();
  };
  const bind = async (version: number, sharedPromptId: string | null) => json(await f.human(`/templates/${w.id}`, "PATCH", {
    version, stages: [{ ...fields, id: w.stages[0]!.id, sharedPromptId }],
  }), 200);
  f.session.agents = f.session.agents.map((agent) => agent.id === agentId
    ? { ...agent, status: "running", activeTurn: { turnId: "previous", startedAt: "2026-01-01" } } : agent);
  await rerun();
  const reused = current();
  expect(reused.paseo_agent_id).toBe(agentId);
  expect(f.session.sends.at(-1)?.text).not.toContain(p.content);

  await json(await f.human(`/prompt-templates/${p.id}`, "PATCH", { version: 0, name: "Replacement name", content: "Never confirmed" }), 200);
  await migrate();
  const admitted = f.session.sends.at(-1)!;
  f.session.submittedPrompts.push({ agentId, clientMessageId: admitted.messageId, turnId: "reused-turn" });
  f.session.agents = f.session.agents.map((agent) => agent.id === agentId
    ? { ...agent, status: "error", activeTurn: null, lastError: "429 quota" } : agent);
  while (f.session.pendingWaitCount() > 1) f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  const replacement = vi.spyOn(f.session, "createAgent").mockRejectedValueOnce(new Error("daemon rejected"));
  f.session.releaseWait({ status: "error", error: "429 quota", lastMessage: null });
  await vi.waitFor(() => expect(current()).toMatchObject({ status: "error", paseo_agent_id: null }));
  expect(replacement).toHaveBeenCalledOnce();
  const snapshot = { sharedPromptId: p.id, sharedPromptName: p.name, sharedPromptVersion: 0 };
  const detail = await json(await f.human(`/tasks/${task}`), 200);
  expect(detail.runs).toContainEqual(expect.objectContaining({ id: reused.id, ...snapshot }));
  expect(await f.mcp(f.admin, "get_stage_runs", { taskId: task, runId: reused.id })).toMatchObject({ run: snapshot });

  await bind(w.version, null);
  await migrate();
  const sends = f.session.sends.length;
  await rerun();
  expect(current().paseo_agent_id).not.toBe(agentId);
  expect(f.session.sends).toHaveLength(sends);
  expect(f.session.creates.at(-1)?.options.prompt).not.toContain("Stage instructions:");
  const history = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage&runId=${reused.id}&includeOmitted=true`), 200);
  expect(history.currentStage).toMatchObject({ ...snapshot, promptTemplate: p.content });
  expect(history.currentRun).toMatchObject(snapshot);
});

it.each(["direct rejection", "ledger rejection", "unresolved ledger"] as const)("reports the correct prompt provenance for a newly bound quota replacement: %s", async (outcome) => {
  const session = new FakeSession();
  session.serverId = "synthetic-ledger";
  session.creationLifecycle = true;
  const f = await setup(session);
  const p = await f.prompt("New shared procedure", "Never accepted");
  const fields = { ...stage, promptTemplate: "Original local instructions", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/other" }] };
  const w = await f.workflow("Bind after initial dispatch", [fields], false);
  const task = await f.start(w.id);
  const run = f.store.tasks.getTask(task)!.current_run_id!;
  await json(await f.human(`/templates/${w.id}`, "PATCH", {
    version: w.version, stages: [{ ...fields, id: w.stages[0]!.id, sharedPromptId: p.id }],
  }), 200);
  const plan = await json(await f.human(`/tasks/${task}/template-migration/preview`, "POST", {}), 200);
  await json(await f.human(`/tasks/${task}/template-migration`, "POST", { planToken: plan.planToken }), 200);
  const unresolved = outcome === "unresolved ledger";
  if (outcome !== "direct rejection") {
    session.creationSticky = {
      supported: true, error: null,
      snapshot: {
        kind: "agent", idempotencyKey: "synthetic-replacement", revision: 1, phase: "failed",
        workspaceId: null, agentId: null, error: "daemon rejected", outcomeUnknown: unresolved,
      },
    };
  }
  const replacement = vi.spyOn(session, "createAgent").mockRejectedValueOnce(new Error(outcome === "direct rejection" ? "daemon rejected" : "Transport closed (code 1006)"));
  f.session.agents = f.session.agents.map((agent) => ({ ...agent, status: "error", activeTurn: null }));
  f.session.releaseWait({ status: "error", error: "429 quota", lastMessage: null });
  if (unresolved) {
    await vi.waitFor(() => expect(f.store.runs.getStageRun(run)?.unreconciled_nonce).toEqual(expect.any(String)));
    await f.engine.closeTask(task, owner, { reason: "Close while awaiting confirmation", expectedRunId: run });
  } else {
    await vi.waitFor(() => expect(f.store.runs.getStageRun(run)).toMatchObject({ status: "error", paseo_agent_id: null }));
  }
  expect(replacement.mock.calls[0]?.[0].systemPrompt).toContain(combined(p.content, fields.promptTemplate));

  const ctx = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage&runId=${run}&includeOmitted=true`), 200);
  if (unresolved) {
    expect(ctx.currentStage).toMatchObject({ sharedPromptId: p.id, promptTemplate: combined(p.content, fields.promptTemplate) });
    expect(ctx.currentRun).toMatchObject({ status: "canceled", sharedPromptId: p.id });
    const dedup = await json(await f.rest(f.admin, `/tasks/${task}/context?mode=stage&runId=${run}`), 200);
    expect(dedup.currentStage).not.toHaveProperty("promptTemplateInPrompt");
    return;
  }
  expect(ctx.currentStage.promptTemplate).toBe(fields.promptTemplate);
  const detail = await json(await f.human(`/tasks/${task}`), 200);
  const { run: history } = await f.mcp(f.admin, "get_stage_runs", { taskId: task, runId: run });
  for (const result of [ctx.currentStage, ctx.currentRun, detail.runs.find((row: { id: string }) => row.id === run), history]) {
    expect(result).toBeDefined();
    expect(result).not.toHaveProperty("sharedPromptId");
    expect(result).not.toHaveProperty("sharedPromptName");
    expect(result).not.toHaveProperty("sharedPromptVersion");
  }
});

it("does not report an unconfirmed shared snapshot after the first create is rejected", async () => {
  const f = await setup();
  const p = await f.prompt("Unconfirmed first snapshot", "Initial procedure");
  const w = await f.workflow("Reject first create", [{ ...stage, sharedPromptId: p.id }]);
  vi.spyOn(f.session, "createAgent").mockRejectedValueOnce(new Error("daemon rejected"));
  const task = await f.start(w.id);
  const run = f.store.tasks.getTask(task)!.current_run_id!;
  const detail = await json(await f.human(`/tasks/${task}`), 200);
  const failedRun = detail.runs.find((row: { id: string }) => row.id === run);
  expect(failedRun).toMatchObject({ status: "error" });
  expect(failedRun).not.toHaveProperty("sharedPromptId");
  expect(failedRun).not.toHaveProperty("sharedPromptName");
  expect(failedRun).not.toHaveProperty("sharedPromptVersion");
});

it.each([
  ["allowAgentDispatch", ["workflow:approve_human", "tasks:accept"]],
  ["allowAgentSubmitSetupProposal", ["setup_history:read"]],
] as const)("requires the privileges of active %s references when updating the shared prompt via REST or MCP", async (flag, permissions) => {
  const f = await setup();
  const p = await f.prompt("Protected catalog entry", "Original instructions");
  const ordinary = await f.prompt("Ordinary catalog entry", "Original ordinary instructions");
  await f.workflow("Real-time binding", [{ ...stage, sharedPromptId: p.id, [flag]: true }, { ...stage, name: "Ordinary", sharedPromptId: ordinary.id }]);
  const config = await f.token({ name: "Catalog editor", permissions: ["config:write"] });
  const payload = { version: 0, content: "Revised instructions" };
  const update = (token: string, id: string, body: object) => f.rest(token, `/prompt-templates/${id}`, "PATCH", body);
  const auditCount = f.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs WHERE action = 'prompt_template.updated'");
  const before = auditCount.get();
  expect((await json(await update(config, p.id, payload), 403)).error.code).toBe("insufficient_permission");
  expect(await f.mcp(config, "update_prompt_template", { id: p.id, ...payload })).toMatchObject({ status: 403, code: "insufficient_permission" });
  expect((await json(await f.human(`/prompt-templates/${p.id}`), 200)).promptTemplate).toMatchObject({ version: 0, content: p.content });
  expect(auditCount.get()).toEqual(before);
  expect((await json(await update(config, ordinary.id, payload), 200)).promptTemplate).toMatchObject({ version: 1, content: payload.content });
  const scoped = await f.token({ name: "Privileged catalog editor", permissions: ["config:write", ...permissions] });
  expect((await json(await update(scoped, p.id, payload), 200)).promptTemplate).toMatchObject({ version: 1, content: payload.content });
  expect(await f.mcp(scoped, "update_prompt_template", { id: p.id, version: 1, content: p.content })).toMatchObject({ promptTemplate: { version: 2, content: p.content } });
});

it.each(["allowAgentDispatch", "allowAgentSubmitSetupProposal"] as const)("protects same-id snapshot changes to a stage with %s", async (flag) => {
  const f = await setup();
  const p = await f.prompt("Protected SOP", "Old instructions");
  const privileged = { ...stage, sharedPromptId: p.id, [flag]: true };
  const sibling = { ...stage, name: "Ordinary stage" };
  const w = await f.workflow("Protected binding", [privileged, sibling]);
  const configToken = await f.token({ name: "Template editor", permissions: ["config:write"] });
  const { template } = await json(await f.rest(configToken, `/templates/${w.id}`, "PATCH", {
    version: w.version, stages: [
      { ...privileged, id: w.stages[0]!.id },
      { ...sibling, id: w.stages[1]!.id, promptTemplate: "Only edit the ordinary stage" },
    ],
  }), 200);
  expect(template.stages[1].promptTemplate).toBe("Only edit the ordinary stage");
  const id = await f.start(w.id);
  const token = await f.token({ name: "Workflow editor", permissions: ["tasks:read", "workflow:write"] });
  const task = f.store.tasks.getTask(id)!;
  const patch = (bearer: string) => f.rest(bearer, `/tasks/${id}/workflow/patch`, "POST", {
    reason: "Refresh shared SOP", expectedRunId: task.current_run_id, expectedStageId: task.current_stage_id,
    ops: [{ op: "update_stage", stageId: task.current_stage_id, fields: { sharedPromptId: p.id } }],
  });
  await json(await f.human(`/prompt-templates/${p.id}`, "PATCH", { version: 0, content: "Updated instructions" }), 200);
  expect((await json(await patch(token), 403)).error.code).toBe("insufficient_permission");
  expect(f.store.workflow.getTaskStage(task.current_stage_id!)).toMatchObject({ shared_prompt_version: 0, shared_prompt_content: p.content });
  if (flag === "allowAgentSubmitSetupProposal") {
    const preview = await json(await f.human(`/tasks/${id}/template-migration/preview`, "POST", {}), 200);
    const migrate = (bearer: string) => f.rest(bearer, `/tasks/${id}/template-migration`, "POST", { planToken: preview.planToken });
    expect((await json(await migrate(token), 403)).error.code).toBe("insufficient_permission");
    expect(f.store.workflow.getTaskStage(task.current_stage_id!)).toMatchObject({ shared_prompt_version: 0, shared_prompt_content: p.content });
    await json(await migrate(f.admin), 200);
  } else {
    await json(await patch(f.admin), 200);
  }
  expect(f.store.workflow.getTaskStage(task.current_stage_id!)).toMatchObject({ shared_prompt_version: 1, shared_prompt_content: "Updated instructions" });
  await json(await patch(token), 200);
});

it("keeps shared content out of audit and shares, preserves v1 imports, and counts combined length without duplicate noise", async () => {
  const f = await setup();
  const content = "SHARED_BODY_ONLY\n" + "x".repeat(3_000);
  const p = await f.prompt("Reused content", content);
  const plain = await f.workflow("Plain source", [{ ...stage, promptTemplate: "local" }]);
  const exported = (await json(await f.human(`/templates/${plain.id}/export`, "POST"), 200)).template;
  const w = await f.workflow("Bound target", [{ ...stage, sharedPromptId: p.id, promptTemplate: "local" }, { ...stage, name: "Another", sharedPromptId: p.id }]);
  const { promptCheck } = await json(await f.human(`/templates/${w.id}`, "PATCH", { version: w.version, description: "No duplicate shared blocks" }), 200);
  expect(promptCheck.summary).toMatchObject({ longStageCount: 2, crossDuplicateCount: 0, intraDuplicateCount: 0 });
  expect((await json(await f.human(`/templates/${w.id}/export`, "POST"), 400)).error.code).toBe("template_export_shared_prompt_unsupported");
  const task = await f.start(w.id);
  const response = await json(await f.human(`/prompt-templates/${p.id}`, "DELETE"), 409);
  expect(response.error.details.workflowStages).toHaveLength(2);
  expect(JSON.stringify(response)).not.toContain("SHARED_BODY_ONLY");
  const { template } = await json(await f.human(`/templates/${w.id}`, "PATCH", { version: w.version + 1, stages: exported.stages }), 200);
  expect(template.stages[0]).toMatchObject({ id: w.stages[0]!.id, sharedPromptId: p.id, promptTemplate: "local" });
  const audit = JSON.stringify(f.store.db.prepare("SELECT affected_json FROM admin_audit_logs").all());
  expect(audit).not.toContain("SHARED_BODY_ONLY");
  expect(audit).toContain("contentSha256");
  const shareToken = (await json(await f.human(`/tasks/${task}/shares`, "POST", { preset: "1d", includeWorkflow: true, includeComments: true }), 201)).token;
  const share = await f.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } });
  expect(share.status).toBe(200);
  const text = await share.text();
  expect(text).toContain("local");
  expect(text).not.toMatch(/SHARED_BODY_ONLY|sharedPrompt/);
});

it("denies explicit bindings to stage tokens across patch, direct and split dispatch, including explicit null", async () => {
  const f = await setup();
  const p = await f.prompt("Admin only", "shared");
  const w = await f.workflow("Stage grants", [{ ...stage, allowAgentEditFutureStages: true }, { ...stage, name: "Future" }]);
  const task = await f.start(w.id);
  const active = f.store.tasks.getTask(task)!;
  const future = f.store.workflow.listTaskStages(task)[1]!;
  const token = bindRunToken(f.store, active.current_run_id!);
  for (const [url, method] of [["/prompt-templates", "GET"], ["/prompt-templates", "POST"], [`/prompt-templates/${p.id}`, "GET"], [`/prompt-templates/${p.id}/references`, "GET"], [`/prompt-templates/${p.id}`, "PATCH"], [`/prompt-templates/${p.id}`, "DELETE"]] as const) {
    expect((await f.rest(token, url, method)).status).toBe(403);
  }
  expect(await f.mcp(token, "list_prompt_templates", {})).toMatchObject({ status: 403, code: "forbidden" });
  const read = await f.token({ name: "Read catalog only", permissions: ["config:read"] });
  expect((await json(await f.rest(read, "/prompt-templates"), 200)).promptTemplates[0].id).toBe(p.id);
  expect((await f.rest(read, `/prompt-templates/${p.id}/references`)).status).toBe(403);
  expect(await f.mcp(read, "update_prompt_template", { id: p.id, version: 0, content: "Unauthorized" })).toMatchObject({ status: 403 });
  expect(await f.mcp(f.admin, "get_prompt_template", { promptTemplateId: p.id })).toMatchObject({ promptTemplate: { content: "shared" }, references: { workflowStages: [] } });
  const patch = { expectedRunId: active.current_run_id, expectedStageId: active.current_stage_id, reason: "Change", ops: [{ op: "update_stage", stageId: future.id, fields: { sharedPromptId: null } }] };
  expect((await json(await f.rest(token, `/tasks/${task}/workflow/patch`, "POST", patch), 403)).error.code).toBe("forbidden");
  const dispatchWorkflow = await f.workflow("Dispatch grant", [{ ...stage, allowAgentDispatch: true }]);
  const dispatchTask = await f.start(dispatchWorkflow.id);
  const dispatchRun = f.store.tasks.getTask(dispatchTask)!.current_run_id!;
  const dispatchToken = bindRunToken(f.store, dispatchRun);
  const custom = { ...stage, sharedPromptId: p.id };
  for (const body of [{ action: "run_direct", stages: [custom] }, { action: "split", tasks: [{ title: "Child", stages: [custom] }, { title: "Other" }] }]) {
    expect((await json(await f.rest(dispatchToken, `/tasks/${dispatchTask}/dispatch`, "POST", { ...body, reason: "Dispatch" }), 403)).error.code).toBe("forbidden");
  }
  expect(f.store.tasks.getTask(dispatchTask)?.current_run_id).toBe(dispatchRun);
  expect(f.store.tasks.getTask(task)?.current_run_id).toBe(active.current_run_id);
  expect(f.store.workflow.getTaskStage(future.id)?.shared_prompt_id).toBeNull();
  const adminPatch = { ...patch, ops: [{ op: "update_stage", stageId: future.id, fields: { sharedPromptId: p.id, promptTemplate: "  local  " } }] };
  const patchUrl = `/tasks/${task}/workflow/patch`;
  const longer = { ...patch, ops: [{ op: "update_stage", stageId: future.id, fields: { promptTemplate: "X".repeat(20_001) } }] };
  expect((await json(await f.rest(f.admin, patchUrl, "POST", longer), 400)).error).toMatchObject({ code: "bad_field", message: "Stage description has an invalid length." });
  await json(await f.rest(f.admin, patchUrl, "POST", adminPatch), 200);
  expect(f.store.workflow.getTaskStage(future.id)).toMatchObject({ shared_prompt_id: p.id, shared_prompt_content: "shared", prompt_template: "  local  " });
  expect((await json(await f.rest(f.admin, patchUrl, "POST", longer), 400)).error.code).toBe("prompt_too_long");
  expect(f.store.workflow.getTaskStage(future.id)?.prompt_template).toBe("  local  ");
});

it("keeps the current agent's local and shared parts together when migration skips a kind change", async () => {
  const f = await setup();
  const p = await f.prompt("Original shared", "Keep the shared part");
  const w = await f.workflow("Current kind guard", [{ ...stage, sharedPromptId: p.id, promptTemplate: "Keep the local part" }]);
  const task = await f.start(w.id);
  const stageId = f.store.tasks.getTask(task)!.current_stage_id!;
  await json(await f.human(`/templates/${w.id}`, "PATCH", { version: w.version, stages: [
    { id: w.stages[0]!.id, name: "Renamed review", kind: "human_only", promptTemplate: "New human review notes" },
  ] }), 200);
  const preview = await json(await f.human(`/tasks/${task}/template-migration/preview`, "POST", {}), 200);
  expect(preview.skippedItems).toEqual(expect.arrayContaining([expect.objectContaining({ code: "migration_current_kind_changed" })]));
  expect(preview.stageDiff[0].promptDiff).toBeNull();
  await json(await f.human(`/tasks/${task}/template-migration`, "POST", { planToken: preview.planToken }), 200);
  expect(f.store.workflow.getTaskStage(stageId)).toMatchObject({ kind: "agent", shared_prompt_content: p.content, prompt_template: "Keep the local part" });
});

it("freezes bindings for custom starts, start patches, and admin dispatch; routes an authorized stage token to a bound workflow", async () => {
  const f = await setup();
  const p = await f.prompt("Stage procedure", "Procedure bytes\n");
  const create = async (templateId?: string) => (await json(await f.human("/tasks", "POST", { title: "Start variants", projectId: f.project, templateId }), 201)).task.id as string;
  const adminStart = (id: string, body: object) => f.rest(f.admin, `/tasks/${id}/start`, "POST", body);
  const snapshot = { shared_prompt_content: p.content, shared_prompt_version: p.version, shared_prompt_name: p.name, shared_prompt_id: p.id };
  const one = await create();
  await json(await adminStart(one, { stages: [{ ...stage, sharedPromptId: p.id }] }), 200);
  expect(f.store.workflow.listTaskStages(one)[0]).toMatchObject(snapshot);
  const plain = await f.workflow("Unbound starting template", [stage]);
  const two = await create(plain.id);
  await json(await adminStart(two, { stagePatches: [{ op: "update_stage", stageId: plain.stages[0]!.id, fields: { sharedPromptId: p.id } }] }), 200);
  expect(f.store.workflow.listTaskStages(two)[0]).toMatchObject(snapshot);

  const dispatch = await f.workflow("Admin dispatch variants", [{ ...stage, allowAgentDispatch: true }]);
  const direct = await f.start(dispatch.id);
  const directRun = f.store.tasks.getTask(direct)!.current_run_id!;
  await json(await f.rest(f.admin, `/tasks/${direct}/dispatch`, "POST", { reason: "Admin direct", expectedRunId: directRun, action: "run_direct", stages: [{ ...stage, sharedPromptId: p.id }] }), 200);
  expect(f.store.workflow.listTaskStages(direct)[1]).toMatchObject(snapshot);

  const split = await f.start(dispatch.id);
  const splitRun = f.store.tasks.getTask(split)!.current_run_id!;
  await json(await f.rest(f.admin, `/tasks/${split}/dispatch`, "POST", { reason: "Admin split", expectedRunId: splitRun, action: "split", tasks: [
    { title: "Bound child", autoStart: false, stages: [{ ...stage, sharedPromptId: p.id }] }, { title: "Plain child", autoStart: false, stages: [stage] },
  ] }), 200);
  const children = f.store.tasks.listTasks({ projectId: f.project }).filter((item) => item.title === "Bound child");
  expect(children).toHaveLength(1);
  expect(f.store.workflow.listTaskStages(children[0]!.id)[0]).toMatchObject(snapshot);

  const bound = await f.workflow("Target route", [{ ...stage, sharedPromptId: p.id }]);
  const route = await f.start(dispatch.id);
  const token = bindRunToken(f.store, f.store.tasks.getTask(route)!.current_run_id!);
  const context = await json(await f.rest(token, `/tasks/${route}/dispatch/context`), 200);
  expect(JSON.stringify(context)).not.toContain(p.content.trim());
  await json(await f.rest(token, `/tasks/${route}/dispatch`, "POST", { reason: "Authorized route", action: "route_project_template", projectId: f.project, templateId: bound.id }), 200);
  expect(f.store.workflow.listTaskStages(route)[1]).toMatchObject(snapshot);
});

it("fails closed on a missing task snapshot, and reopens without overwriting valid snapshots", async () => {
  const f = await setup();
  const p = await f.prompt("Frozen content", "private procedure");
  const w = await f.workflow("Fail closed", [{ ...stage, sharedPromptId: p.id }], false);
  const id = await f.start(w.id);
  const active = f.store.tasks.getTask(id)!;
  const stageId = active.current_stage_id!;
  const reopened = new FolioStore(path.join(f.root, "desk", "desk.sqlite"));
  try { expect(reopened.workflow.getTaskStage(stageId)?.shared_prompt_content).toBe(p.content); } finally { reopened.close(); }
  f.store.db.prepare("UPDATE task_stages SET shared_prompt_content = NULL WHERE id = ?").run(stageId);
  const calls = f.session.creates.length;
  await f.engine.rejectStage(id, stageId, owner, { reason: "Corrupt snapshot", expectedRunId: active.current_run_id });
  await f.bridge.drain();
  expect(f.session.creates).toHaveLength(calls);
  const run = f.store.runs.listStageRuns(id).at(-1);
  expect(run).toMatchObject({ status: "error", error: expect.stringContaining("快照") });
});
