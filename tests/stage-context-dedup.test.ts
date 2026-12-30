import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { runMigrations } from "../server/store/migrations/index.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, type FakeSession } from "./helpers.js";

type Booted = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
const opened: Booted[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
  for (const dir of dirs.splice(0)) await cleanup(dir);
});

async function setupDesk(opts: {
  inject?: boolean;
  reuseStageAgent?: boolean;
  stages: Array<{
    name: string;
    kind: "agent" | "human_only" | "delay";
    provider?: string;
    promptTemplate?: string;
    bindSharedPrompt?: boolean;
    delaySeconds?: number;
    allowAgentDispatch?: boolean;
    allowAgentEditFutureStages?: boolean;
    allowAgentSubmitSetupProposal?: boolean;
    modelCandidates?: Array<{ provider: string; modeId: string | null; thinkingOptionId: string | null }>;
  }>;
  sharedPrompt?: { name: string; content: string };
}) {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (urlPath: string, method: string, body?: unknown) => desk.app.request(`http://localhost/api${urlPath}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  if (opts.inject === false) {
    expect((await request(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
  }
  let sharedPromptId: string | null = null;
  if (opts.sharedPrompt) {
    const promptResponse = await request("/prompt-templates", "POST", opts.sharedPrompt);
    expect(promptResponse.status).toBe(201);
    sharedPromptId = ((await promptResponse.json()) as { promptTemplate: { id: string } }).promptTemplate.id;
  }
  const { project } = await (await request("/projects", "POST", {
    name: "Dedup", defaultConnectionId: connectionId, defaultCwd: "/repo",
  })).json() as { project: { id: string } };
  const { template } = await (await request("/templates", "POST", {
    name: "Dedup", catalogConnectionId: connectionId, reuseStageAgent: opts.reuseStageAgent ?? true,
    stages: opts.stages.map(({ bindSharedPrompt, ...stage }) => bindSharedPrompt ? { ...stage, sharedPromptId } : stage),
  })).json() as { template: { id: string } };
  const createTask = async (title: string, description = "", acceptanceCriteria = "") => {
    const { task } = await (await request("/tasks", "POST", {
      title, description, acceptanceCriteria, projectId: project.id, templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.id, template.id);
    return task.id;
  };
  const startTask = async (taskId: string) => {
    expect((await request(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
  };
  const issueAdmin = async () => {
    const res = await request("/tokens", "POST", { name: "Dedup admin" });
    expect(res.status).toBe(201);
    return (await res.json() as { secret: string }).secret;
  };
  return { ...desk, auth, connectionId, projectId: project.id, templateId: template.id, sharedPromptId, request, createTask, startTask, issueAdmin };
}

async function readContext(
  desk: OpenedFolio,
  token: string,
  taskId: string,
  transport: "REST" | "MCP",
  params: { mode?: string; includeOmitted?: unknown; runId?: string } = {},
) {
  if (transport === "REST") {
    const search = new URLSearchParams();
    if (params.mode !== undefined) search.set("mode", params.mode);
    if (params.includeOmitted !== undefined) search.set("includeOmitted", String(params.includeOmitted));
    if (params.runId !== undefined) search.set("runId", params.runId);
    const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?${search.toString()}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  }
  const args: Record<string, unknown> = { taskId };
  if (params.mode !== undefined) args.mode = params.mode;
  if (params.includeOmitted !== undefined) args.includeOmitted = params.includeOmitted;
  if (params.runId !== undefined) args.runId = params.runId;
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task_context", arguments: args } }),
  });
  const rpc = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  const parsed = JSON.parse(rpc.result!.content![0]!.text);
  return { status: rpc.result?.isError ? (parsed.status ?? 400) : response.status, body: parsed };
}

describe("stage prompt and context deduplication", () => {
  it.each([
    [true, "REST"],
    [true, "MCP"],
    [false, "REST"],
    [false, "MCP"],
  ] as const)("omits delivered promptTemplate on first read and returns it on includeOmitted or mode=full (inject: %s, transport: %s)", async (inject, transport) => {
    const longPrompt = `Stage guide:\n${"Do step carefully. ".repeat(120).trim()}`;
    const desk = await setupDesk({
      inject,
      stages: [{ name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: longPrompt }],
    });
    const taskId = await desk.createTask("Prompt dedup", "Short desc", "AC 1");
    await desk.startTask(taskId);
    const admin = await desk.issueAdmin();
    const runToken = desk.session.creates[0]?.options.env?.FOLIO_TOKEN;
    const bearer = inject ? runToken! : admin;

    // ACK-pending starting window: prompt already armed in pending_stage_prompt.
    const currentRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    desk.store.runs.updateStageRun(currentRunId, { status: "starting", updated_at: new Date().toISOString() });
    desk.store.runs.setPendingStagePrompt(currentRunId, longPrompt);
    const startingCtx = await readContext(desk, bearer, taskId, transport, { mode: "stage" });
    expect(startingCtx.status).toBe(200);
    expect(startingCtx.body.currentStage.promptTemplate).toBeUndefined();
    expect(startingCtx.body.currentStage).toMatchObject({
      promptTemplateInPrompt: true, promptTemplateLength: longPrompt.length,
    });
    desk.store.runs.confirmPendingStagePrompt(currentRunId, new Date().toISOString(), {
      connectionId: desk.connectionId,
      endpointGeneration: desk.store.connections.getConnection(desk.connectionId)?.endpoint_generation ?? 0,
      agentId: desk.store.runs.getStageRun(currentRunId)!.paseo_agent_id!,
    });

    // Confirmed running state: prompt recorded in stage_prompt_confirmations.
    desk.store.runs.updateStageRun(currentRunId, { status: "running", updated_at: new Date().toISOString() });
    const compact = await readContext(desk, bearer, taskId, transport, { mode: "stage" });
    expect(compact.status).toBe(200);
    expect(compact.body.currentStage.promptTemplate).toBeUndefined();
    expect(compact.body.currentStage).toMatchObject({
      promptTemplateInPrompt: true, promptTemplateLength: longPrompt.length,
    });
    expect(compact.body.readMore.omitted).toContain("includeOmitted=true");
    expect(compact.body.readMore.omitted).toContain('mode="stage"');
    expect(compact.body.readMore.omitted).toContain(`runId="${currentRunId}"`);
    expect(compact.body.readMore.omitted).toMatch(/mode="full".*current stage configuration.*not the prompt dispatched/i);
    expect(desk.session.creates[0]!.options.prompt).not.toContain(longPrompt);
    expect(desk.session.creates[0]!.options.systemPrompt).toContain(longPrompt);

    // Explicit includeOmitted=true returns full promptTemplate.
    const reread = await readContext(desk, bearer, taskId, transport, { mode: "stage", includeOmitted: true });
    expect(reread.status).toBe(200);
    expect(reread.body.currentStage.promptTemplate).toBe(longPrompt);
    expect(reread.body.currentStage.promptTemplateInPrompt).toBeUndefined();
    expect(reread.body.readMore.omitted).toBeUndefined();

    // mode=full also returns full promptTemplate.
    const full = await readContext(desk, bearer, taskId, transport, { mode: "full" });
    expect(full.status).toBe(200);
    expect(full.body.stages[0].promptTemplate).toBe(longPrompt);
  });

  it("keeps full promptTemplate for all 6 fallback cases", async () => {
    const prompt = "Fallback prompt text";
    const desk = await setupDesk({
      inject: true,
      stages: [
        { name: "Empty", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "   " },
        { name: "Human", kind: "human_only", promptTemplate: prompt },
        { name: "Delay", kind: "delay", delaySeconds: 60, promptTemplate: prompt },
        { name: "Agent", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: prompt },
      ],
    });
    const admin = await desk.issueAdmin();
    const taskId = await desk.createTask("Fallback cases");
    await desk.startTask(taskId);
    const human = { kind: "human" as const, name: "Owner" };

    // 1. Empty/whitespace prompt template
    const emptyCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(emptyCtx.body.currentStage.promptTemplate).toBe("");
    expect(emptyCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();
    const emptyStageId = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!.task_stage_id;
    desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("   ", emptyStageId);
    const wsCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(wsCtx.body.currentStage.promptTemplate).toBe("   ");
    expect(wsCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();
    await desk.engine.deliverStage(taskId, desk.store.tasks.getTask(taskId)!.current_run_id!, human, { summary: "ok" });

    // 2. Non-agent stage: human_only
    const humanCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(humanCtx.body.currentStage.promptTemplate).toBe(prompt);
    expect(humanCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();
    await desk.engine.deliverStage(taskId, desk.store.tasks.getTask(taskId)!.current_run_id!, human, { summary: "ok" });

    // 3. Non-agent stage: delay
    const delayCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(delayCtx.body.currentStage.promptTemplate).toBe(prompt);
    expect(delayCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();
    await desk.engine.deliverStage(taskId, desk.store.tasks.getTask(taskId)!.current_run_id!, human, { summary: "ok" });

    const agentRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentStageId = desk.store.runs.getStageRun(agentRunId)!.task_stage_id;

    // 4. Running prompt migrated/edited
    desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("MIGRATED_PROMPT", agentStageId);
    const migratedCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(migratedCtx.body.currentStage.promptTemplate).toBe("MIGRATED_PROMPT");
    expect(migratedCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();

    // Restore original prompt so it matches confirmation again, then verify 5 & 6.
    desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run(prompt, agentStageId);

    // 5. External session
    desk.store.runs.markExternalSession(agentRunId);
    const externalCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(externalCtx.body.currentStage.promptTemplate).toBe(prompt);
    expect(externalCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();

    // 6. Legacy run with no pending_stage_prompt and no confirmation record
    desk.store.db.prepare("UPDATE stage_runs SET external_session = 0, pending_stage_prompt = NULL WHERE id = ?").run(agentRunId);
    desk.store.db.prepare("DELETE FROM stage_prompt_confirmations WHERE stage_run_id = ?").run(agentRunId);
    const legacyCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(legacyCtx.body.currentStage.promptTemplate).toBe(prompt);
    expect(legacyCtx.body.currentStage.promptTemplateInPrompt).toBeUndefined();
  });

  it("rejects invalid includeOmitted values with 400 bad_field", async () => {
    const desk = await setupDesk({
      inject: true,
      stages: [{ name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "Work" }],
    });
    const admin = await desk.issueAdmin();
    const taskId = await desk.createTask("Bad query");
    await desk.startTask(taskId);
    for (const bad of ["", "yes", "123"]) {
      const rest = await readContext(desk, admin, taskId, "REST", { mode: "stage", includeOmitted: bad });
      expect(rest.status).toBe(400);
      expect(rest.body.error.code).toBe("bad_field");
    }
    for (const bad of ["", "yes", 123, null]) {
      const mcp = await readContext(desk, admin, taskId, "MCP", { mode: "stage", includeOmitted: bad });
      expect(mcp.status).toBe(400);
      expect(mcp.body.code).toBe("bad_field");
    }
  });

  it("omits unchanged task body on same-session reuse and restores full body after edit or new session", async () => {
    const desc = `Long description\n${"Detail paragraph. ".repeat(120).trim()}`;
    const ac = `Acceptance\n${"Check item. ".repeat(80).trim()}`;
    const prompt = `Stage prompt\n${"Instruction line. ".repeat(80).trim()}`;
    const desk = await setupDesk({
      inject: true,
      reuseStageAgent: true,
      stages: [{
        name: "Implement", kind: "agent",
        modelCandidates: [
          { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
          { provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null },
        ],
        promptTemplate: prompt,
      }],
    });
    const human = { kind: "human" as const, name: "Owner" };
    const admin = await desk.issueAdmin();
    const taskId = await desk.createTask("Reuse body dedup", desc, ac);
    await desk.startTask(taskId);

    // First run always includes full description and acceptanceCriteria (reused_body_hash is null).
    const firstRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    const firstCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(firstCtx.body.task.description).toBe(desc);
    expect(firstCtx.body.task.acceptanceCriteria).toBe(ac);
    expect(firstCtx.body.currentStage.promptTemplateInPrompt).toBe(true);

    // Re-enter same session with unchanged body.
    await desk.engine.rejectStage(taskId, firstRun.task_stage_id, human, { reason: "Fix edge case", expectedRunId: firstRun.id });
    await desk.bridge.drain();
    const reusedRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(reusedRun.paseo_agent_id).toBe(firstRun.paseo_agent_id);
    const reusedCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(reusedCtx.body.task.description).toBeUndefined();
    expect(reusedCtx.body.task.acceptanceCriteria).toBeUndefined();
    expect(reusedCtx.body.task).toMatchObject({
      descriptionInSession: true, descriptionLength: desc.length,
      acceptanceCriteriaInSession: true, acceptanceCriteriaLength: ac.length,
    });
    expect(reusedCtx.body.currentStage.promptTemplateInPrompt).toBe(true);
    expect(reusedCtx.body.rejection.reason).toBe("Fix edge case");
    expect(reusedCtx.body.readMore.omitted).toBeTruthy();

    // Explicit includeOmitted=true returns full body and prompt.
    const reread = await readContext(desk, admin, taskId, "MCP", { mode: "stage", includeOmitted: true });
    expect(reread.body.task.description).toBe(desc);
    expect(reread.body.task.acceptanceCriteria).toBe(ac);
    expect(reread.body.currentStage.promptTemplate).toBe(prompt);

    // Editing task body during the reused run immediately returns the updated full body.
    const editedDesc = `${desc}\nUPDATED`;
    expect((await desk.request(`/tasks/${taskId}`, "PATCH", { description: editedDesc })).status).toBe(200);
    const afterEdit = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(afterEdit.body.task.description).toBe(editedDesc);
    expect(afterEdit.body.task.acceptanceCriteria).toBe(ac);
    expect(afterEdit.body.task.descriptionInSession).toBeUndefined();

    // If a subsequent reuse cannot reuse the agent (archived), the newly created session gets the full body.
    const agent = desk.session.agents.find((item) => item.id === reusedRun.paseo_agent_id);
    if (agent) agent.archivedAt = new Date().toISOString();
    await desk.engine.rejectStage(taskId, reusedRun.task_stage_id, human, { reason: "Fresh session", expectedRunId: reusedRun.id });
    await desk.bridge.drain();
    const freshRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(freshRun.paseo_agent_id).not.toBe(reusedRun.paseo_agent_id);
    expect(freshRun.reused_body_hash ?? null).toBeNull();
    const freshCtx = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(freshCtx.body.task.description).toBe(editedDesc);
    expect(freshCtx.body.task.acceptanceCriteria).toBe(ac);
  });

  it("clears reused_body_hash on clearPendingStagePrompt and new respawn setPendingStagePrompt", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "folio-dedup-store-"));
    dirs.push(dir);
    const store = new FolioStore(path.join(dir, "desk.sqlite"));
    try {
      store.tasks.ensureDefaultProject();
      const now = "2026-12-20T00:00:00.000Z";
      store.db.prepare("INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, created_at, updated_at) VALUES ('t1', (SELECT id FROM projects LIMIT 1), 'T', 'in_progress', 'human', 'O', 'O', ?, ?)").run(now, now);
      store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, prompt_template, created_at, updated_at) VALUES ('s1', 't1', 0, 'S', 'agent', 'P', ?, ?)").run(now, now);
      store.db.prepare("INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at) VALUES ('r1', 't1', 's1', 1, 'agent', 'starting', ?, ?)").run(now, now);

      store.runs.setPendingStagePrompt("r1", "P", { delivery: "native", bodyHash: "hash_new", reusedBodyHash: "hash_old" });
      expect(store.runs.getStageRun("r1")).toMatchObject({
        pending_stage_prompt: "P", pending_stage_prompt_delivery: "native",
        pending_body_hash: "hash_new", reused_body_hash: "hash_old",
      });

      // Confirm preserves reused_body_hash while clearing pending columns.
      store.runs.confirmPendingStagePrompt("r1", now, { connectionId: "con_1", endpointGeneration: 0, agentId: "agt_1" });
      expect(store.runs.getStageRun("r1")).toMatchObject({
        pending_stage_prompt: null, pending_stage_prompt_delivery: null,
        pending_body_hash: null, reused_body_hash: "hash_old",
      });
      const confirmed = { prompt: "P", taskBodyHash: "hash_new", sharedPromptId: null, stagePromptDelivery: "native" };
      expect(store.runs.latestConfirmedStageState({ taskId: "t1", stageIds: ["s1"], connectionId: "con_1", endpointGeneration: 0, agentId: "agt_1" })).toEqual(confirmed);
      expect(store.runs.latestConfirmedRunSessionState({ stageRunId: "r1", connectionId: "con_1", endpointGeneration: 0, agentId: "agt_1" })).toEqual(confirmed);
      expect(store.runs.latestConfirmedRunSessionState({ stageRunId: "r1", connectionId: "con_2", endpointGeneration: 0, agentId: "agt_1" })).toBeNull();
      expect(store.runs.latestConfirmedRunSessionState({ stageRunId: "r1", connectionId: "con_1", endpointGeneration: 1, agentId: "agt_1" })).toBeNull();
      expect(store.runs.latestConfirmedRunSessionState({ stageRunId: "r1", connectionId: "con_1", endpointGeneration: 0, agentId: "agt_2" })).toBeNull();

      // Default setPendingStagePrompt (new/respawn create) clears reused_body_hash.
      store.runs.setPendingStagePrompt("r1", "P2", { delivery: "native", bodyHash: "hash_respawn" });
      expect(store.runs.getStageRun("r1")).toMatchObject({
        pending_stage_prompt: "P2", pending_stage_prompt_delivery: "native",
        pending_body_hash: "hash_respawn", reused_body_hash: null,
      });

      // clearPendingStagePrompt clears all three columns.
      store.runs.setPendingStagePrompt("r1", "P3", { delivery: "prompt_fallback", bodyHash: "h3", reusedBodyHash: "h2" });
      store.runs.clearPendingStagePrompt("r1");
      expect(store.runs.getStageRun("r1")).toMatchObject({
        pending_stage_prompt: null, pending_stage_prompt_delivery: null,
        pending_body_hash: null, reused_body_hash: null,
      });

      // dispatchedStagePrompt only matches the confirmation recorded for the bound session.
      store.runs.updateStageRun("r1", { paseo_agent_id: "agt_1", connection_id: "con_1", paseo_endpoint_generation: 0, updated_at: now });
      expect(store.runs.dispatchedStagePrompt(store.runs.getStageRun("r1")!, false)?.prompt).toBe("P");
      store.runs.updateStageRun("r1", { connection_id: "con_2", updated_at: now });
      expect(store.runs.dispatchedStagePrompt(store.runs.getStageRun("r1")!, false)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("migrates legacy databases idempotently without backfilling existing rows", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "folio-dedup-mig-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "desk.sqlite");
    const store = new FolioStore(dbPath);
    const now = "2026-12-20T00:00:00.000Z";
    store.tasks.ensureDefaultProject();
    store.db.prepare("INSERT INTO tasks(id, project_id, title, description, acceptance_criteria, status, owner_type, owner_name, reviewer_name, created_at, updated_at) VALUES ('t1', (SELECT id FROM projects LIMIT 1), 'T', 'D', 'A', 'in_progress', 'human', 'O', 'O', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, prompt_template, created_at, updated_at) VALUES ('s1', 't1', 0, 'S', 'agent', 'P', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, paseo_agent_id, started_at, updated_at) VALUES ('r1', 't1', 's1', 1, 'agent', 'running', 'agt_1', ?, ?)").run(now, now);
    store.db.prepare("INSERT INTO stage_prompt_confirmations(task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, created_at) VALUES ('t1', 's1', 'r1', 'con_1', 0, 'agt_1', 'P', ?)").run(now);
    store.close();

    // Simulate pre-010 schema by dropping the new columns and index.
    const raw = new Database(dbPath);
    raw.exec("DROP INDEX IF EXISTS idx_stage_prompt_confirmations_run");
    raw.exec("ALTER TABLE stage_runs DROP COLUMN pending_body_hash");
    raw.exec("ALTER TABLE stage_runs DROP COLUMN reused_body_hash");
    raw.exec("ALTER TABLE stage_runs DROP COLUMN pending_stage_prompt_delivery");
    raw.exec("ALTER TABLE stage_prompt_confirmations DROP COLUMN task_body_hash");
    raw.exec("ALTER TABLE stage_prompt_confirmations DROP COLUMN stage_prompt_delivery");
    runMigrations(raw, { schedulingSettingKey: "scheduling_policy" });
    runMigrations(raw, { schedulingSettingKey: "scheduling_policy" });
    const runRow = raw.prepare("SELECT pending_body_hash, reused_body_hash, pending_stage_prompt_delivery FROM stage_runs WHERE id = 'r1'").get();
    const confirmRow = raw.prepare("SELECT task_body_hash, stage_prompt_delivery FROM stage_prompt_confirmations WHERE stage_run_id = 'r1'").get();
    expect(runRow).toEqual({ pending_body_hash: null, reused_body_hash: null, pending_stage_prompt_delivery: null });
    expect(confirmRow).toEqual({ task_body_hash: null, stage_prompt_delivery: null });
    const index = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stage_prompt_confirmations_run'").get();
    expect(index).toEqual({ name: "idx_stage_prompt_confirmations_run" });
    raw.close();
  });

  it("keeps dispatch stage deliveryGuidance aligned with dispatch_task and avoids repetition", async () => {
    const desk = await setupDesk({
      inject: true,
      stages: [{
        name: "Dispatch", kind: "agent", provider: "omp/viate/grok-4.7",
        promptTemplate: "Route this task.", allowAgentDispatch: true,
      }],
    });
    const taskId = await desk.createTask("Route me", "Need routing", "Routed");
    await desk.startTask(taskId);
    const token = desk.session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const ctx = await readContext(desk, token, taskId, "MCP", { mode: "stage" });
    expect(ctx.status).toBe(200);
    expect(ctx.body.rules.canDispatch).toBe(true);
    expect(ctx.body.rules.deliveryGuidance).toMatch(/dispatch_task/i);
    expect(ctx.body.rules.deliveryGuidance).toMatch(/do not call deliver_stage/i);
    expect(ctx.body.rules.dispatchGuidance).toContain("get_dispatch_context");
    expect(ctx.body.rules.dispatchGuidance).toContain("dispatch_task");
    expect(ctx.body.rules.modeGuidance).toBeUndefined();
    expect(ctx.body.rules.futureStageGuidance).toBeUndefined();
    expect(ctx.body.readMore.attachments).toBeUndefined();
  });

  it("keeps a typical 10 KB prompt + 3 KB body uninjected first read well below 8 KB", async () => {
    const longPrompt = `Instructions:\n${"Execute carefully with verification. ".repeat(280)}`;
    const longDesc = `Background:\n${"Detailed requirement text. ".repeat(80)}`;
    const longAc = `Acceptance:\n${"Observable check result. ".repeat(40)}`;
    expect(Buffer.byteLength(longPrompt, "utf8")).toBeGreaterThan(10_000);
    expect(Buffer.byteLength(longDesc + longAc, "utf8")).toBeGreaterThan(3_000);

    const desk = await setupDesk({
      inject: false,
      reuseStageAgent: true,
      stages: [{ name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: longPrompt }],
    });
    const admin = await desk.issueAdmin();
    const taskId = await desk.createTask("Size budget", longDesc, longAc);
    await desk.startTask(taskId);

    const first = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(first.status).toBe(200);
    const firstBytes = Buffer.byteLength(JSON.stringify(first.body), "utf8");
    expect(firstBytes).toBeLessThan(8_192);
    expect(first.body.currentStage.promptTemplate).toBeUndefined();
    expect(first.body.readMore.attachments).toBeUndefined();
    expect(first.body.rules).not.toHaveProperty("authGuidance");

    const firstRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageId = desk.store.runs.getStageRun(firstRunId)!.task_stage_id;
    await desk.engine.rejectStage(taskId, stageId, { kind: "human", name: "Owner" }, { reason: "Retry", expectedRunId: firstRunId });
    await desk.bridge.drain();
    const reused = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(reused.status).toBe(200);
    const reusedBytes = Buffer.byteLength(JSON.stringify(reused.body), "utf8");
    expect(reusedBytes).toBeLessThan(firstBytes - 2_500);
  });

  it("returns the dispatched shared v1 snapshot by runId after migration to v2 while mode=full shows v2", async () => {
    const desk = await setupDesk({
      stages: [{ name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "Local", bindSharedPrompt: true }],
      sharedPrompt: { name: "Shared SOP", content: "Shared v1" },
    });
    const taskId = await desk.createTask("Shared migration", "desc", "ac");
    await desk.startTask(taskId);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const admin = await desk.issueAdmin();
    const combinedV1 = "Shared procedure:\nShared v1\n\nStage-specific instructions:\nLocal";
    const first = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(first.status).toBe(200);
    expect(first.body.currentStage).toMatchObject({
      sharedPromptId: desk.sharedPromptId, sharedPromptName: "Shared SOP", sharedPromptVersion: 0,
      promptTemplateInPrompt: true, promptTemplateLength: combinedV1.length,
    });
    expect(first.body.currentStage).not.toHaveProperty("promptTemplate");
    expect(first.body.readMore.omitted).toContain(`runId="${runId}"`);

    expect((await desk.request(`/prompt-templates/${desk.sharedPromptId}`, "PATCH", { version: 0, content: "Shared v2" })).status).toBe(200);
    const preview = await desk.request(`/tasks/${taskId}/template-migration/preview`, "POST", {});
    expect(preview.status).toBe(200);
    const plan = await preview.json() as { canMigrate: boolean; planToken: string };
    expect(plan.canMigrate).toBe(true);
    expect((await desk.request(`/tasks/${taskId}/template-migration`, "POST", { planToken: plan.planToken })).status).toBe(200);

    const active = await readContext(desk, admin, taskId, "REST", { mode: "stage" });
    expect(active.body.currentStage).toMatchObject({
      sharedPromptVersion: 0, promptTemplateInPrompt: true, promptTemplateLength: combinedV1.length,
    });
    const historical = await readContext(desk, admin, taskId, "REST", { mode: "stage", runId, includeOmitted: true });
    expect(historical.body.currentStage).toMatchObject({
      promptTemplate: combinedV1, sharedPromptVersion: 0,
    });
    const historicalMcp = await readContext(desk, admin, taskId, "MCP", { mode: "stage", runId, includeOmitted: true });
    expect(historicalMcp.body.currentStage).toMatchObject({
      promptTemplate: combinedV1, sharedPromptVersion: 0,
    });
    const dedup = await readContext(desk, admin, taskId, "REST", { mode: "stage", runId });
    expect(dedup.body.currentStage).toMatchObject({
      promptTemplateInPrompt: true, promptTemplateLength: combinedV1.length,
    });
    expect(dedup.body.readMore.omitted).toContain(`runId="${runId}"`);
    const full = await readContext(desk, admin, taskId, "REST", { mode: "full" });
    expect(full.body.stages[0]).toMatchObject({ promptTemplate: "Local", sharedPromptContent: "Shared v2" });
  });

  it.each(["REST", "MCP"] as const)("returns the frozen local prompt on includeOmitted after an in-place stage prompt change while compact and full show the new prompt (transport: %s)", async (transport) => {
    const promptA = "LOCAL_STAGE_PROMPT_ALPHA";
    const promptB = "LOCAL_STAGE_PROMPT_BETA";
    const desk = await setupDesk({
      stages: [{ name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: promptA }],
    });
    const taskId = await desk.createTask("Local prompt migration", "desc", "ac");
    await desk.startTask(taskId);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const token = desk.session.creates[0]!.options.env!.FOLIO_TOKEN!;
    expect(desk.session.creates[0]!.options.prompt).not.toContain(promptA);
    expect(desk.session.creates[0]!.options.systemPrompt).toContain(promptA);

    const first = await readContext(desk, token, taskId, transport, { mode: "stage" });
    expect(first.status).toBe(200);
    expect(first.body.currentStage).toMatchObject({
      promptTemplateInPrompt: true, promptTemplateLength: promptA.length,
    });
    expect(first.body.currentStage).not.toHaveProperty("promptTemplate");
    expect(first.body.readMore.omitted).toContain(`runId="${runId}"`);
    expect(first.body.readMore.omitted).toContain("includeOmitted=true");

    const stageId = desk.store.runs.getStageRun(runId)!.task_stage_id;
    desk.store.workflow.updateActiveStagePrompt(taskId, stageId, promptB, new Date().toISOString());
    expect(desk.store.tasks.getTask(taskId)!.current_run_id).toBe(runId);

    const frozen = await readContext(desk, token, taskId, transport, { mode: "stage", runId, includeOmitted: true });
    expect(frozen.status).toBe(200);
    expect(frozen.body.currentStage.promptTemplate).toBe(promptA);
    expect(frozen.body.currentStage.promptTemplateInPrompt).toBeUndefined();

    const compact = await readContext(desk, token, taskId, transport, { mode: "stage" });
    expect(compact.status).toBe(200);
    expect(compact.body.currentStage.promptTemplate).toBe(promptB);
    expect(compact.body.currentStage.promptTemplateInPrompt).toBeUndefined();

    const full = await readContext(desk, token, taskId, transport, { mode: "full" });
    expect(full.status).toBe(200);
    expect(full.body.stages[0].promptTemplate).toBe(promptB);
  });

  it("keeps the confirmed reuse body hash on send-back but clears unconfirmed prompt state on close", async () => {
    const desk = await setupDesk({
      stages: [{ name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "PROMPT" }],
    });
    const human = { kind: "human" as const, name: "Owner" };
    const taskId = await desk.createTask("Terminal prompt cleanup", "Long body", "AC");
    await desk.startTask(taskId);
    const firstRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const firstRun = desk.store.runs.getStageRun(firstRunId)!;
    await desk.engine.rejectStage(taskId, firstRun.task_stage_id, human, { reason: "Retry", expectedRunId: firstRunId });
    await desk.bridge.drain();
    const confirmed = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(confirmed.paseo_agent_id).toBe(firstRun.paseo_agent_id);
    expect(confirmed.reused_body_hash).toBeTruthy();
    const send = desk.session.send.bind(desk.session);
    vi.spyOn(desk.session, "send").mockImplementationOnce(async (id, text, options) => {
      await send(id, text, options);
      throw Object.assign(new Error("ack lost"), { outcome: "unknown" });
    });
    await desk.engine.rejectStage(taskId, confirmed.task_stage_id, human, { reason: "Reject confirmed reuse", expectedRunId: confirmed.id });
    await desk.bridge.drain();
    const pendingRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    expect(pendingRun.reuse_dispatch_json).toBeTruthy();
    expect(pendingRun.reused_body_hash).toBeTruthy();
    expect(pendingRun.pending_stage_prompt).toBe("PROMPT");
    expect(pendingRun.pending_stage_prompt_delivery).toBe("native");

    await desk.engine.closeTask(taskId, human, { reason: "Cancel unconfirmed reuse", expectedRunId: pendingRun.id });
    await desk.bridge.drain();
    const rejectedPending = desk.store.runs.getStageRun(pendingRun.id)!;
    expect(rejectedPending).toMatchObject({
      status: "canceled", reuse_dispatch_json: null, reused_body_hash: null,
      pending_stage_prompt: null, pending_stage_prompt_delivery: null, pending_body_hash: null,
    });

    const rejectedConfirmed = desk.store.runs.getStageRun(confirmed.id)!;
    expect(rejectedConfirmed).toMatchObject({ status: "rejected", paseo_agent_id: firstRun.paseo_agent_id });
    expect(rejectedConfirmed.reused_body_hash).toBe(confirmed.reused_body_hash);
  });
});
