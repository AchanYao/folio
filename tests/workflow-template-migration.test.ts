import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskTemplateMigrationPreview, TaskStageDto, WorkflowStageDto } from "@shared/dto/workflow.js";
import { TOKEN_PERMISSIONS } from "@shared/token-permissions.js";
import { readStageRuns, readTaskContext } from "../server/api/agent/ops.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, cleanup, expectedStartupPrompt, login, withStoredVersion } from "./helpers.js";

const opened: (OpenedFolio & { root: string })[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human_only" as const };
const WORKTREE_CWD = "/worktrees/original-workspace";

async function setup(names = ["A", "B", "C"], agentOwner = false, isolateWorkspace = false, ownerCwd: string | null = "/repo", withFallback = false,
  options?: { prompts: string[]; allAgents?: boolean; reuseStageAgent?: boolean }) {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const request = (path: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${path}`, body);
    return desk.app.request(`http://localhost/api${path}`, authed(auth, {
      method,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  let connectionId: string | undefined;
  if (agentOwner) {
    desk.session.holdWaits = true;
    const response = await request("/connections", "POST", { name: "Fake Paseo", url: "ws://127.0.0.1:6767/ws" });
    expect(response.status).toBe(201);
    connectionId = (await response.json()).connection.id;
    expect((await request(`/connections/${connectionId}/watch`, "POST", {})).status).toBe(200);
  }
  const { template } = await (await request("/templates", "POST", {
    name: "阶段迁移测试", catalogConnectionId: connectionId, reuseStageAgent: options?.reuseStageAgent,
    stages: names.map((name, position) => ({ ...human, name, position, autoAdvance: false, promptTemplate: options?.prompts[position],
      ...(agentOwner && (position === 0 || options?.allAgents) ? { kind: "agent", connectionId, cwd: ownerCwd, provider: "codex/gpt-6.1-sol", isolateWorkspace,
        ...(withFallback ? { modelCandidates: ["codex/gpt-6.1-sol", "omp/viate/grok-4.7"].map((provider) => ({ provider })) } : {}) } : {}) })),
  })).json() as { template: { id: string; stages: WorkflowStageDto[] } };
  const { project } = await (await request("/projects", "POST", { name: "迁移项目", defaultConnectionId: connectionId, defaultCwd: agentOwner ? "/repo" : undefined })).json();
  async function create(title: string): Promise<string> {
    const { task } = await (await request("/tasks", "POST", { projectId: project.id, title, description: "保留正文", templateId: template.id })).json();
    bindTaskSnapshot(desk.store, task.id, template.id);
    return task.id;
  }
  const id = await create("待迁移");
  const taskPath = `/tasks/${id}`;
  const edit = (stages: object[], extra = {}) => request(`/templates/${template.id}`, "PATCH", { stages, ...extra });
  const preview = async (): Promise<TaskTemplateMigrationPreview> => {
    const response = await request(`${taskPath}/template-migration/preview`, "POST", {});
    expect(response.status).toBe(200);
    return response.json();
  };
  const confirm = (planToken: string | null) => request(`${taskPath}/template-migration`, "POST", { planToken });
  const stages = () => desk.store.workflow.listTaskStages(id);
  const task = () => desk.store.tasks.getTask(id)!;
  const runs = () => desk.store.runs.listStageRuns(id);
  const start = () => request(`${taskPath}/start`, "POST");
  const editStages = () => template.stages.map((stage) => ({ ...stage }));
  function pauseAfter(count: number) {
    // Most scenarios target the migration's acceptance of a persisted boundary, independently of launch.
    const original = stages();
    original.slice(0, count).forEach(({ id: stageId }) => desk.store.workflow.updateTaskStage(stageId, { status: "delivered", updated_at: "delivered" }));
    desk.store.tasks.updateTask(id, { workflow_state: "waiting_human", current_stage_id: original[count - 1]!.id, updated_at: "delivered" });
  }
  async function deliverWorkspaceOwner() {
    const { session, store, engine } = desk;
    session.createdWorkspaceId = "ws_original";
    const createAgent = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      const created = await createAgent(options);
      // Like the SDK's workspace reuse path, return the workspace's execution directory.
      return options.workspaceId ? { ...created, cwd: WORKTREE_CWD } : created;
    };
    expect((await start()).status).toBe(200);
    const ownerRun = runs()[0]!;
    expect(ownerRun.cwd).toBe("/repo");
    expect(session.creates[0]?.options).toMatchObject({ cwd: "/repo", worktree: { mode: "branch-off" } });
    if (withFallback) {
      session.releaseAgentError({ error: "429 insufficient_quota", lastMessage: "跨厂重建" }, ownerRun.paseo_agent_id!);
      await expect.poll(() => store.runs.getStageRun(ownerRun.id)).toMatchObject({
        status: "running", provider: "omp/viate/grok-4.7", cwd: WORKTREE_CWD, paseo_workspace_id: "ws_original",
      });
      expect(session.creates[1]?.options.workspaceId).toBe("ws_original");
      expect(session.creates[1]?.options.worktree).toBeUndefined();
    }
    await engine.deliverStage(id, ownerRun.id, { kind: "agent", name: "开发", stageRunId: ownerRun.id }, { summary: "已交付" });
    expect(task().workflow_state).toBe("waiting_human");
    return ownerRun.id;
  }
  return { ...desk, connectionId, request, create, id, taskPath, template, edit, preview, confirm, stages, task, runs, start, editStages, pauseAfter, deliverWorkspaceOwner };
}

const arrange = (stages: object[]) => stages.map((stage, position) => ({ ...stage, position }));

async function currentContext(f: Pick<OpenedFolio, "app">, taskId: string, token: string, includeOmitted = true) {
  const response = await f.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "get_task_context", arguments: { taskId, mode: "stage", ...(includeOmitted ? { includeOmitted: true } : {}) } },
    }),
  });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError).not.toBe(true);
  const context = JSON.parse(result.content[0].text) as { task: { id: string }; currentStage: { promptTemplate?: string; promptTemplateInPrompt?: boolean; promptTemplateLength?: number } | null };
  expect(context.task.id).toBe(taskId);
  return context.currentStage;
}

describe("task template migration", () => {
  it("starts a fresh session with the committed prompt when migration wins an in-flight reuse check", async () => {
    const f = await setup(["Current"], true, false, "/repo", false, { reuseStageAgent: true, prompts: ["OLD-ROLE-MARKER"] });
    expect((await f.start()).status).toBe(200);
    const run = f.runs()[0]!;
    const inspecting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const refresh = f.session.refreshAgent.bind(f.session);
    vi.spyOn(f.session, "refreshAgent").mockImplementationOnce(async (...args) => {
      inspecting.resolve();
      await resume.promise;
      return refresh(...args);
    });
    const reentry = f.request(`${f.taskPath}/stages/${run.task_stage_id}/reject`, "POST", { expectedRunId: run.id, reason: "Retry now" });
    try {
      await inspecting.promise;
      expect(f.runs().at(-1)?.status).toBe("starting");
      expect((await f.edit([{ ...f.template.stages[0]!, promptTemplate: "NEW-ROLE-MARKER" }])).status).toBe(200);
      const plan = await f.preview();
      expect((await f.confirm(plan.planToken)).status).toBe(200);
      expect(f.session.sends).toHaveLength(0);
    } finally {
      resume.resolve();
      await reentry;
    }
    expect((await reentry).status).toBe(200);
    await f.bridge.drain();
    expect(f.session.creates).toHaveLength(2);
    const resumed = f.runs().at(-1)!;
    expect(resumed.paseo_agent_id).not.toBe(run.paseo_agent_id);
    expect(f.session.sends).toHaveLength(0);
    expect(f.session.creates[1]!.options.systemPrompt).toContain("<stage-instructions>\nNEW-ROLE-MARKER\n</stage-instructions>");
    expect(f.session.creates[1]!.options.systemPrompt).not.toContain("OLD-ROLE-MARKER");
  });

  it("sends the prompt committed during worktree verification of a cross-provider rebuild", async () => {
    const f = await setup(["Probe"], true, true, "/repo", true, { prompts: ["OLD-PROBE"] });
    f.session.createdWorkspaceId = null;
    f.session.revealWorkspaceId = "ws_probe";
    expect((await f.start()).status).toBe(200);
    expect(f.session.creates[0]!.options.systemPrompt).toContain("OLD-PROBE");
    const inspecting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const refresh = f.session.refreshAgent.bind(f.session);
    let refreshes = 0;
    vi.spyOn(f.session, "refreshAgent").mockImplementation(async (...args) => {
      refreshes += 1;
      // The provider switch reuses the authoritative quota snapshot.
      if (refreshes === 2) {
        inspecting.resolve();
        await resume.promise;
      }
      return refresh(...args);
    });
    f.session.releaseAgentError({ error: "429 rate limit", lastMessage: "中断" });
    try {
      await inspecting.promise;
      expect((await f.edit([{ ...f.template.stages[0]!, promptTemplate: "NEW-PROBE" }])).status).toBe(200);
      const plan = await f.preview();
      expect((await f.confirm(plan.planToken)).status).toBe(200);
      expect(f.stages()[0]?.prompt_template).toBe("NEW-PROBE");
      expect(f.session.creates).toHaveLength(1);
    } finally {
      resume.resolve();
    }
    await expect.poll(() => f.session.creates.length).toBe(2);
    const prompt = f.session.creates[1]!.options.prompt ?? "";
    expect(prompt).toBe(expectedStartupPrompt(f.id, "待迁移"));
    expect(prompt).not.toContain("OLD-PROBE");
    expect(f.session.creates[1]!.options).toMatchObject({ provider: "omp/viate/grok-4.7", workspaceId: "ws_probe" });
    expect(f.session.creates[1]!.options.systemPrompt).toContain("<stage-instructions>\nNEW-PROBE\n</stage-instructions>");
    expect(await currentContext(f, f.id, f.session.creates[1]!.options.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: "NEW-PROBE" });
  });

  it.each(["NEW-NEXT", ""])("patches an open run in place and applies the new prompts on advance and re-entry (%j)", async (nextPrompt) => {
    const f = await setup(["Current", "Next"], true, false, "/repo", false, {
      allAgents: true, reuseStageAgent: true, prompts: ["OLD-CURRENT", "OLD-NEXT"],
    });
    const peer = await f.create("Unmigrated peer");
    const dependent = await f.create("Downstream task");
    expect((await f.start()).status).toBe(200);
    const first = f.runs()[0]!;
    const firstLaunch = f.session.creates[0]!.options;
    const token = firstLaunch.env!.FOLIO_TOKEN!;
    expect(await currentContext(f, f.id, token)).toMatchObject({ promptTemplate: "OLD-CURRENT" });
    const [current, next] = f.editStages();
    const previousStages = f.stages();
    expect((await f.request(`${f.taskPath}/links`, "POST", { targetTaskId: dependent, relation: "blocks", unlockStageId: previousStages[0]!.id })).status).toBe(201);
    expect((await f.edit(arrange([
      { ...current!, promptTemplate: "NEW-CURRENT", name: "Renamed" },
      { ...next!, promptTemplate: nextPrompt },
      { ...human, name: "Added", promptTemplate: "ADDED" },
    ]), { maxRejects: 9, rejectLimitPrompt: "Different guidance" })).status).toBe(200);
    const peerBefore = [f.store.tasks.getTask(peer), f.store.workflow.listTaskStages(peer), f.store.runs.listStageRuns(peer), f.store.collaboration.listActivity(peer)];
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, hasChanges: true, skippedItems: [], stageDiff: [
      { action: "updated", promptDiff: { before: "OLD-CURRENT", after: "NEW-CURRENT" } },
      { action: "updated", promptDiff: { before: "OLD-NEXT", after: nextPrompt } },
      { action: "added", promptDiff: null },
    ], patchSummary: { updatedStages: [{ name: "Renamed" }, { name: "Next" }], insertedStages: [{ name: "Added", kind: "human_only" }] } });
    expect(plan.affectedUnlockLinks).toMatchObject([{ targetTaskId: dependent, previousStageName: "Current", compatible: true }]);
    expect(plan.warnings.join("\n")).toMatch(/不中断|不会被中断/);
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.task()).toMatchObject({ current_run_id: first.id, max_rejects: 9, reject_limit_prompt: "Different guidance", auto_reject_count: 0 });
    expect(f.runs()).toEqual([first]);
    expect(f.stages().map((stage) => [stage.name, stage.prompt_template, stage.status])).toEqual([
      ["Renamed", "NEW-CURRENT", "active"],
      ["Next", nextPrompt, "pending"],
      ["Added", "ADDED", "pending"],
    ]);
    expect([f.store.tasks.getTask(peer), f.store.workflow.listTaskStages(peer), f.store.runs.listStageRuns(peer), f.store.collaboration.listActivity(peer)]).toEqual(peerBefore);
    expect(f.store.collaboration.listActivity(f.id).find(({ kind }) => kind === "workflow_migrated")?.body).toMatch(/^Patch 迁移：更新 2 个阶段，新增 1，移除 0。/);
    expect(f.session.creates).toHaveLength(1);
    expect(f.session.sends).toHaveLength(0);

    await f.engine.deliverStage(f.id, first.id, { kind: "agent", name: "开发", stageRunId: first.id }, { summary: "Original delivery" });
    expect(f.task().workflow_state).toBe("waiting_human");
    const delivered = f.runs()[0]!;
    const [currentStage, nextStage] = f.stages();
    expect((await f.request(`${f.taskPath}/stages/${currentStage!.id}/approve`, "POST", { expectedRunId: first.id })).status).toBe(200);
    const nextRun = f.runs()[1]!;
    expect(nextRun.task_stage_id).toBe(nextStage!.id);
    expect(f.session.creates[1]!.options.prompt).toBe(expectedStartupPrompt(f.id, "待迁移"));
    expect(await currentContext(f, f.id, f.session.creates[1]!.options.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: nextPrompt });
    expect((await f.request(`${f.taskPath}/stages/${nextStage!.id}/reject`, "POST", {
      reason: "Recheck", targetStageId: currentStage!.id, expectedRunId: nextRun.id,
    })).status).toBe(200);
    expect(f.session.creates).toHaveLength(3);
    const returned = f.runs().at(-1)!;
    expect(returned.paseo_agent_id).not.toBe(first.paseo_agent_id);
    expect(f.session.sends).toHaveLength(0);
    const replacement = f.session.creates[2]!.options;
    expect(replacement.systemPrompt).toContain("<stage-instructions>\nNEW-CURRENT\n</stage-instructions>");
    expect(replacement.systemPrompt).not.toContain("OLD-CURRENT");
    expect(await currentContext(f, f.id, replacement.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: "NEW-CURRENT" });
    expect(f.runs()[0]).toEqual(delivered);
    expect((await f.request(`/tasks/${peer}/start`, "POST")).status).toBe(200);
    expect(await currentContext(f, peer, f.session.creates.find(({ options }) => options.env?.FOLIO_TASK_ID === peer)!.options.env!.FOLIO_TOKEN!))
      .toMatchObject({ promptTemplate: "OLD-CURRENT" });
  });

  it.each(["NEW-A-role", ""])("executes the selected task's migrated prompt %j without changing the peer", async (updatedPrompt) => {
    const f = await setup(["Action"], true, false, "/repo", false, { prompts: ["OLD-A-role"] });
    const stage = f.template.stages[0]!;
    expect((await f.edit([{ ...stage, promptTemplate: "OLD-B-role" }])).status).toBe(200);
    const b = await f.create("Unmigrated peer");
    const snapshot = (id: string) => [f.store.tasks.getTask(id), f.store.workflow.listTaskStages(id), f.store.runs.listStageRuns(id), f.store.collaboration.listActivity(id)];
    const originalA = snapshot(f.id);
    const originalB = snapshot(b);

    expect((await f.edit([{ ...stage, promptTemplate: updatedPrompt }])).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, stageDiff: [{ promptDiff: { before: "OLD-A-role", after: updatedPrompt } }] });
    expect(snapshot(f.id)).toEqual(originalA);
    expect(snapshot(b)).toEqual(originalB);
    expect(f.session.creates).toHaveLength(0);

    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.task()).toMatchObject({ workflow_state: "idle", current_run_id: null });
    expect(f.stages()).toMatchObject([{ prompt_template: updatedPrompt }]);
    expect(snapshot(b)).toEqual(originalB);
    expect(f.runs()).toEqual([]);
    expect(f.session.creates).toHaveLength(0);

    expect((await f.start()).status).toBe(200);
    expect((await f.request(`/tasks/${b}/start`, "POST")).status).toBe(200);
    expect(f.session.creates).toHaveLength(2);
    const [launchA, launchB] = f.session.creates.map(({ options }) => options);
    expect(await currentContext(f, f.id, launchA!.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: updatedPrompt });
    expect(await currentContext(f, b, launchB!.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: "OLD-B-role" });
    expect(launchA!.prompt ?? "").not.toMatch(/OLD-[AB]-role/);
    expect(launchB!.prompt ?? "").not.toContain("NEW-A-role");
  });

  it.each([false, true])("patches a paused current stage prompt and uses it on re-entry (reuse: %s)", async (reuseStageAgent) => {
    const f = await setup(["Delivery", "Review"], true, false, "/repo", false, {
      allAgents: true, reuseStageAgent, prompts: ["OLD-DELIVERY-role", "OLD-REVIEW-role"],
    });
    expect((await f.start()).status).toBe(200);
    const first = f.runs()[0]!;
    const firstToken = f.session.creates[0]!.options.env!.FOLIO_TOKEN!;
    expect(await currentContext(f, f.id, firstToken)).toMatchObject({ promptTemplate: "OLD-DELIVERY-role" });
    await f.engine.deliverStage(f.id, first.id, { kind: "agent", name: "交付 Agent", stageRunId: first.id }, { summary: "Original delivery" });
    expect(f.task()).toMatchObject({ workflow_state: "waiting_human", current_run_id: first.id });
    const originalRuns = f.runs();
    expect((await f.edit(f.editStages().map((stage) => ({ ...stage, promptTemplate: `NEW-${stage.name.toUpperCase()}-role` })))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, nextStage: { name: "Review" }, stageDiff: [
      { resultStatus: "delivered", promptDiff: { before: "OLD-DELIVERY-role", after: "NEW-DELIVERY-role" } },
      { resultStatus: "pending", promptDiff: { before: "OLD-REVIEW-role", after: "NEW-REVIEW-role" } },
    ] });
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.task()).toMatchObject({ workflow_state: "waiting_human", current_run_id: first.id });
    expect(f.runs()).toEqual(originalRuns);
    expect(f.session.creates).toHaveLength(1);
    expect(f.session.sends).toHaveLength(0);
    expect(f.store.workflow.getTaskStage(first.task_stage_id)).toMatchObject({ archived_at: null, prompt_template: "NEW-DELIVERY-role" });
    const [delivered, pending] = f.stages();
    expect(delivered).toMatchObject({ status: "delivered", prompt_template: "NEW-DELIVERY-role" });
    expect((await f.request(`${f.taskPath}/stages/${delivered!.id}/approve`, "POST", { expectedRunId: first.id })).status).toBe(200);
    const review = f.runs()[1]!;
    expect(review.task_stage_id).toBe(pending!.id);
    const reviewLaunch = f.session.creates[1]!.options;
    expect(await currentContext(f, f.id, reviewLaunch.env!.FOLIO_TOKEN!)).toMatchObject({ promptTemplate: "NEW-REVIEW-role" });
    expect(reviewLaunch.prompt).toBe(expectedStartupPrompt(f.id, "待迁移"));

    expect((await f.request(`${f.taskPath}/stages/${pending!.id}/reject`, "POST", {
      targetStageId: delivered!.id, reason: "Recheck delivery", expectedRunId: review.id,
    })).status).toBe(200);
    await f.bridge.drain();
    const reentry = f.runs().at(-1)!;
    expect(reentry).toMatchObject({ task_stage_id: delivered!.id, status: "running" });
    expect(f.session.creates).toHaveLength(3);
    expect(f.session.sends).toHaveLength(0);
    expect(reentry.paseo_agent_id).not.toBe(first.paseo_agent_id);
    const replacement = f.session.creates[2]!.options;
    expect(replacement.prompt).toBe(expectedStartupPrompt(f.id, "待迁移"));
    expect(replacement.systemPrompt).toContain("<stage-instructions>\nNEW-DELIVERY-role\n</stage-instructions>");
    const token = replacement.env!.FOLIO_TOKEN!;
    expect(await currentContext(f, f.id, token)).toMatchObject({ promptTemplate: "NEW-DELIVERY-role" });
    expect(f.runs()[0]).toEqual(originalRuns[0]);
  });

  it.each(["waiting_human", "delivered"] as const)("adds nullable first-read metadata to a populated old database on repeated startup (%s)", async (status) => {
    const f = await setup(["旧阶段"]);
    expect((await f.start()).status).toBe(200);
    if (status === "delivered") {
      await f.engine.approveStage(f.id, f.stages()[0]!.id, { kind: "human", name: "负责人" }, {
        summary: "升级前的已结束运行", expectedRunId: f.runs()[0]!.id,
      });
    }
    const run = f.runs()[0]!;
    expect(run.status).toBe(status);
    const currentRunId = f.task().current_run_id;
    const file = path.join(f.root, "old-stage-context.sqlite");
    await f.store.db.backup(file);
    const old = new FolioStore(file);
    try {
      old.db.exec(`ALTER TABLE stage_runs DROP COLUMN rejection_json;
        ALTER TABLE stage_runs DROP COLUMN handoff_json;
        ALTER TABLE tasks DROP COLUMN pending_stage_rejection_json;`);
    } finally {
      old.close();
    }
    for (let boot = 0; boot < 2; boot++) {
      const migrated = new FolioStore(file);
      try {
        expect(migrated.tasks.getTask(f.id)).toMatchObject({ current_run_id: currentRunId, pending_stage_rejection_json: null });
        expect(migrated.runs.listStageRuns(f.id)).toEqual([{
          ...run,
          rejection_json: null,
          handoff_json: null,
        }]);
        expect(readTaskContext(migrated, {
          kind: "agent", scope: "admin", name: "迁移验证", tokenId: "fixture", tokenPrefix: "desk_fixture",
          permissions: TOKEN_PERMISSIONS, permissionSet: new Set(TOKEN_PERMISSIONS), canApproveHumanStages: true,
          createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null,
        }, f.id, { mode: "stage", runId: run.id })).toMatchObject({ currentRun: { id: run.id, status }, currentStage: { name: "旧阶段" }, rejection: null, handoff: null });
      } finally {
        migrated.close();
      }
    }
  });

  it("backfills reuse as disabled for existing rows and preserves updates on the next boot", async () => {
    const f = await setup();
    const file = path.join(f.root, "old-reuse.sqlite");
    await f.store.db.backup(file);
    const old = new FolioStore(file);
    try {
      old.db.exec("ALTER TABLE tasks DROP COLUMN reuse_stage_agent; ALTER TABLE workflow_templates DROP COLUMN reuse_stage_agent;");
    } finally {
      old.close();
    }
    const migrated = new FolioStore(file);
    try {
      expect(migrated.templates.getWorkflowTemplate(f.template.id)?.reuse_stage_agent).toBe(0);
      expect(migrated.tasks.getTask(f.id)?.reuse_stage_agent).toBe(0);
      migrated.templates.updateWorkflowTemplate(f.template.id, { reuse_stage_agent: 1, updated_at: "updated" });
    } finally {
      migrated.close();
    }
    const reopened = new FolioStore(file);
    try {
      expect(reopened.templates.getWorkflowTemplate(f.template.id)?.reuse_stage_agent).toBe(1);
      expect(reopened.tasks.getTask(f.id)?.reuse_stage_agent).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it("keeps the reuse preference in each snapshot until explicitly migrated", async () => {
    const f = await setup(undefined, undefined, undefined, undefined, undefined, { prompts: [], reuseStageAgent: false });
    const bad = await f.request(`/templates/${f.template.id}`, "PATCH", { reuseStageAgent: null });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "bad_field" } });
    const saved = await f.request(`/templates/${f.template.id}`, "PATCH", { reuseStageAgent: true });
    expect(await saved.json()).toMatchObject({ template: { reuseStageAgent: true } });
    const peer = await f.create("新快照");
    expect(await (await f.request(`/tasks/${peer}`)).json()).toMatchObject({ task: { reuseStageAgent: true } });
    expect(await (await f.request(f.taskPath)).json()).toMatchObject({ task: { reuseStageAgent: false } });
    const preview = await f.preview();
    expect(preview).toMatchObject({ canMigrate: true, policyDiff: { reuseStageAgent: { before: false, after: true } } });
    expect(await (await f.confirm(preview.planToken)).json()).toMatchObject({ task: { reuseStageAgent: true } });
    expect(f.store.collaboration.listActivity(f.id)).toContainEqual(expect.objectContaining({ kind: "workflow_migrated", body: expect.stringContaining("优先复用同阶段 Agent") }));
  });
  it("keeps stable template IDs, changes neither snapshot on save or preview, and replaces only the selected idle task", async () => {
    const f = await setup();
    const peer = await f.create("仍用旧流程");
    const before = f.stages();
    const peerBefore = f.store.workflow.listTaskStages(peer);
    const [a, b, c] = f.editStages();
    for (const stage of [{ ...a, id: "stg_unknown" }, a]) {
      const response = await f.edit(arrange([a!, stage!]), { maxRejects: 1 });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "bad_stages" } });
      expect(f.store.templates.listWorkflowStages(f.template.id).map(({ id }) => id)).toEqual([a!.id, b!.id, c!.id]);
      expect(f.store.templates.getWorkflowTemplate(f.template.id)?.max_rejects).toBe(3);
    }
    const saved = await f.edit(arrange([{ ...c, name: "C 改名" }, { ...human, name: "X" }, a!]), { maxRejects: 8, archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true });
    expect(saved.status).toBe(200);
    const { template } = await saved.json();
    expect(template.stages.map((stage: WorkflowStageDto) => stage.id)).toEqual([c!.id, expect.not.stringMatching(new RegExp(`${a!.id}|${b!.id}|${c!.id}`)), a!.id]);
    expect(f.stages()).toEqual(before);
    expect(f.store.workflow.listTaskStages(peer)).toEqual(peerBefore);
    f.store.tasks.updateTask(f.id, { auto_reject_count: 2, updated_at: "counted" });
    const activity = f.store.collaboration.listActivity(f.id);
    const task = f.task();
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, hasChanges: true, taskCategory: "unstarted", nextStage: { name: "C 改名", position: 0 }, policyDiff: {
      maxRejects: { before: 3, after: 8 }, archiveAgentOnStageDeliver: { before: false, after: true },
      archiveWorkspaceOnWorkflowComplete: { before: false, after: true }, autoRejectCount: { before: 2, after: 2 },
    } });
    expect(plan.stageDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "updated", configurationChanged: true, previous: expect.objectContaining({ name: "C" }), next: expect.objectContaining({ name: "C 改名" }) }),
      expect.objectContaining({ action: "removed", previous: expect.objectContaining({ name: "B" }), next: null }),
      expect.objectContaining({ action: "added", previous: null, next: expect.objectContaining({ name: "X" }), resultStatus: "pending" }),
    ]));
    expect(await f.preview()).toEqual(plan);
    expect(f.store.collaboration.listActivity(f.id)).toEqual(activity);
    expect(f.task()).toEqual(task);
    expect(f.stages()).toEqual(before);
    expect(f.runs()).toEqual([]);
    const response = await f.confirm(plan.planToken);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ task: { id: f.id, description: "保留正文", workflowState: "idle", currentStageId: null, currentRunId: null, autoRejectCount: 2 } });
    expect(f.stages().map(({ name, status }) => [name, status])).toEqual([["C 改名", "pending"], ["X", "pending"], ["A", "pending"]]);
    expect(f.runs()).toEqual([]);
    expect(f.store.workflow.listTaskStages(peer)).toEqual(peerBefore);
    expect(f.store.collaboration.listActivity(f.id).find(({ kind }) => kind === "workflow_migrated")).toMatchObject({ actor_type: "human", body: expect.stringMatching(/^Patch 迁移：更新 1 个阶段，新增 1，移除 1。/) });
    expect(await f.preview()).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null, blockingReasons: [{ code: "migration_no_changes" }] });
    expect((await f.start()).status).toBe(200);
    expect(f.store.workflow.getTaskStage(f.task().current_stage_id!)?.name).toBe(plan.nextStage!.name);
    expect((await f.request(`/tasks/${peer}/start`, "POST")).status).toBe(200);
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(peer)!.current_stage_id!)?.name).toBe("A");
  });

  it.each(["waiting_dependencies", "waiting_slot"] as const)("keeps %s until a free human stage can leave the slot queue", async (state) => {
    const f = await setup();
    const [a, b, c] = f.editStages();
    const peer = await f.create("已交付前缀");
    const peerStages = f.store.workflow.listTaskStages(peer);
    f.store.workflow.updateTaskStage(peerStages[0]!.id, { status: "delivered", updated_at: "delivered" });
    f.store.tasks.updateTask(peer, { workflow_state: state, current_stage_id: peerStages[1]!.id, updated_at: "waiting" });
    f.store.tasks.updateTask(f.id, { workflow_state: state, current_stage_id: f.stages()[0]!.id, updated_at: "waiting" });
    expect((await f.edit(arrange([a!, b!, { ...human, name: "X" }, c!]))).status).toBe(200);
    for (const [id, next] of [[f.id, "A"], [peer, "B"]] as const) {
      const url = `/tasks/${id}/template-migration`;
      const previewResponse = await f.request(`${url}/preview`, "POST");
      expect(previewResponse.status).toBe(200);
      const plan = await previewResponse.json();
      expect(plan).toMatchObject({ canMigrate: true, taskCategory: "in_progress", nextStage: { name: next } });
      expect((await f.request(url, "POST", { planToken: plan.planToken })).status).toBe(200);
      const task = f.store.tasks.getTask(id)!;
      // A human stage does not need a slot. Draining after migration starts it.
      // A dependency wait is not a slot queue, so it stays put.
      if (state === "waiting_slot") {
        expect(task.workflow_state).toBe("waiting_human");
        expect(task.current_run_id).not.toBeNull();
        expect(f.store.runs.listStageRuns(id)).toHaveLength(1);
      } else {
        expect(task).toMatchObject({ workflow_state: state, current_run_id: null });
        expect(f.store.runs.listStageRuns(id)).toEqual([]);
      }
      expect(f.store.workflow.getTaskStage(task.current_stage_id!)?.name).toBe(next);
      expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["A", "B", "X", "C"]);
    }
  });

  it("keeps actual delivery name and artifacts when inserting work after a manual boundary, then advances to the previewed stage", async () => {
    const f = await setup(["A", "B"], true);
    expect((await f.start()).status).toBe(200);
    const originalRun = f.runs()[0]!;
    expect(originalRun.status).toBe("running");
    await f.engine.deliverStage(f.id, originalRun.id, { kind: "agent", name: "交付 Agent", stageRunId: originalRun.id }, { summary: "A 的成果" });
    expect(f.task()).toMatchObject({ workflow_state: "waiting_human", current_run_id: originalRun.id });
    const oldRun = f.runs()[0]!;
    const attachment = new FormData();
    attachment.set("file", new File(["旧文件"], "delivery.txt"));
    const auth = await login(f.app, f.passphrase);
    const headers = new Headers(authed(auth).headers);
    headers.delete("content-type");
    expect((await f.app.request(`http://localhost/api${f.taskPath}/attachments`, { method: "POST", headers, body: attachment })).status).toBe(201);
    expect((await f.request(`${f.taskPath}/comments`, "POST", { body: "原评论" })).status).toBe(201);
    expect((await f.request(`${f.taskPath}/artifacts`, "POST", { label: "原产物", href: "https://example.com/delivery" })).status).toBe(201);
    const detailsBefore = await (await f.request(f.taskPath)).json();
    const [a, b] = f.editStages();
    expect((await f.edit(arrange([{ ...a, name: "A 新名", autoAdvance: true }, { ...human, name: "X" }, b!]))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, taskCategory: "in_progress", nextStage: { name: "X" } });
    expect(plan.warnings.some((item) => item.includes("不会重跑"))).toBe(true);
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.task()).toMatchObject({ workflow_state: "waiting_human", current_run_id: oldRun.id });
    expect(f.runs()).toEqual([oldRun]);
    const active = f.stages();
    expect(active.map(({ name, status }) => [name, status])).toEqual([["A", "delivered"], ["X", "pending"], ["B", "pending"]]);
    const detailsAfter = await (await f.request(f.taskPath)).json();
    expect(detailsAfter).toMatchObject({ task: { id: f.id, description: "保留正文" }, comments: detailsBefore.comments, attachments: detailsBefore.attachments, artifacts: detailsBefore.artifacts,
      archivedStages: [], runs: [{ id: oldRun.id, taskStageId: oldRun.task_stage_id, deliverySummary: "A 的成果" }] });
    expect(readStageRuns(f.store, {
      kind: "agent", name: "审查员", scope: "admin", tokenId: "fixture", tokenPrefix: "desk_fixture",
      permissions: TOKEN_PERMISSIONS, permissionSet: new Set(TOKEN_PERMISSIONS), canApproveHumanStages: true,
      createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null,
    }, f.id, { runId: oldRun.id })).toMatchObject({ run: { stageName: "A" } });
    const advanced = await f.request(`${f.taskPath}/stages/${active[0]!.id}/approve`, "POST", { expectedRunId: oldRun.id });
    expect(advanced.status).toBe(200);
    expect(f.store.workflow.getTaskStage(f.runs()[1]!.task_stage_id)?.name).toBe(plan.nextStage!.name);
  });

  it("keeps a failed current stage and its blocked card when the template deletes it", async () => {
    const f = await setup();
    f.pauseAfter(1);
    const b = f.stages()[1]!;
    expect((await f.request(`${f.taskPath}/stages/${f.stages()[0]!.id}/approve`, "POST", { expectedRunId: null })).status).toBe(200);
    const run = f.runs()[0]!;
    f.store.runs.updateStageRun(run.id, { status: "error", error: "启动失败", finished_at: "failed", updated_at: "failed" });
    f.store.tasks.updateTask(f.id, { workflow_state: "failed", status: "blocked", updated_at: "failed" });
    const failed = f.runs();
    const [a, , c] = f.editStages();
    expect((await f.edit(arrange([a!, c!]))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: false, planToken: null, nextStage: { name: "B" } });
    expect(plan.blockingReasons.map((item) => item.code)).toContain("migration_current_stage_removed");
    const denied = await f.confirm(plan.planToken ?? "not-a-plan");
    expect(denied.status).toBe(409);
    expect(f.task()).toMatchObject({ workflow_state: "failed", current_run_id: run.id, status: "blocked" });
    expect(f.runs()).toEqual(failed);
    const details = await (await f.request(f.taskPath)).json();
    expect(details.archivedStages).toEqual([]);
    const planTarget = f.task().current_stage_id;
    expect(planTarget).toBe(b.id);
    const count = f.task().auto_reject_count;
    expect((await f.request(`${f.taskPath}/retry`, "POST", { expectedRunId: null })).status).toBe(404);
    expect(f.runs()).toEqual(failed);
    expect((await f.request(`${f.taskPath}/stages/${planTarget}/reject`, "POST", { expectedRunId: run.id, reason: "按新版流程接续" })).status).toBe(200);
    expect(f.runs()).toHaveLength(failed.length + 1);
    expect(f.runs()[0]).toEqual(failed[0]);
    expect(f.task().auto_reject_count).toBe(count + 1);
    expect(f.store.workflow.getTaskStage(f.runs()[1]!.task_stage_id)?.name).toBe("B");
  });

  it.each(["insert", "swap delivered"])("leaves a paused stage unchanged when the template only rearranges delivered history (%s)", async (change) => {
    const f = await setup();
    f.pauseAfter(2);
    const [a, b, c] = f.editStages();
    const x = { ...human, name: "X" };
    const changes: Record<string, object[]> = { insert: [a!, x, b!, c!], "swap delivered": [b!, a!, c!] };
    expect((await f.edit(arrange(changes[change]!))).status).toBe(200);
    const before = f.stages();
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null, nextStage: { name: "C" } });
    expect(plan.blockingReasons.map((reason) => reason.code)).toEqual(["migration_no_changes"]);
    if (change === "swap delivered") expect(plan.warnings.join("\n")).toMatch(/已交付阶段/);
    expect((await f.confirm("not-a-plan")).status).toBe(409);
    expect(f.stages()).toEqual(before);
    expect(f.runs()).toEqual([]);
  });

  it("reports deletion of the paused current stage instead of calling it current", async () => {
    const f = await setup();
    f.pauseAfter(2);
    const [a, , c] = f.editStages();
    expect((await f.edit(arrange([a!, c!]))).status).toBe(200);
    const removed = await f.preview();
    expect(removed).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null });
    expect(removed.blockingReasons.map((reason) => reason.code)).toEqual(["migration_current_stage_removed"]);
    expect(f.stages()).toHaveLength(3);
  });

  it("keeps the paused stage type when the template changes it and still applies other safe fields", async () => {
    const f = await setup();
    f.pauseAfter(2);
    const [a, b, c] = f.editStages();
    expect((await f.edit(arrange([a!, { id: b!.id, name: "B", kind: "delay", delaySeconds: 3600 }, c!]))).status).toBe(200);
    const changed = await f.preview();
    expect(changed.skippedItems.map((reason) => reason.code)).toContain("migration_current_kind_changed");
    const before = f.stages().map((stage) => stage.kind);
    if (changed.planToken) expect((await f.confirm(changed.planToken)).status).toBe(200);
    expect(f.stages().map((stage) => stage.kind)).toEqual(before);
  });

  it("inserts a recreated stage after a delivered prefix and keeps the delivered pause", async () => {
    const f = await setup();
    f.pauseAfter(2);
    const [a, , c] = f.editStages();
    expect((await f.edit(arrange([a!, { ...human, name: "B", autoAdvance: false }, c!]))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, nextStage: { name: "B" } });
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.stages().map((stage) => [stage.name, stage.status])).toEqual([
      ["A", "delivered"], ["B", "delivered"], ["B", "pending"], ["C", "pending"],
    ]);
  });

  it("refuses to remove the last pending stage after a delivered pause", async () => {
    const f = await setup();
    f.pauseAfter(2);
    const [a, b] = f.editStages();
    expect((await f.edit(arrange([a!, b!]))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: false, planToken: null, nextStage: { name: "C" } });
    expect(plan.blockingReasons.map((reason) => reason.code)).toEqual(["migration_no_remaining_stage"]);
    expect((await f.confirm("not-a-plan")).status).toBe(409);
    expect(f.stages()).toHaveLength(3);
  });

  it("permits a legacy unique mapping but refuses a duplicate legacy mapping for a delivered prefix", async () => {
    const f = await setup([" A ", "B"]);
    f.pauseAfter(1);
    f.store.db.prepare("UPDATE task_stages SET source_stage_id = 'stg_pre_migration' WHERE id = ?").run(f.stages()[0]!.id);
    const [a, b] = f.editStages();
    expect((await f.edit(arrange([a!, { ...human, name: " A " }, b!]))).status).toBe(200);
    const ambiguous = await f.preview();
    expect(ambiguous.canMigrate).toBe(false);
    expect(ambiguous.blockingReasons.map((reason) => reason.code)).toEqual(["migration_ambiguous_mapping", "migration_ambiguous_mapping"]);
    expect((await f.edit(arrange([a!, { ...human, name: "X" }, b!]))).status).toBe(200);
    expect(await f.preview()).toMatchObject({ canMigrate: true, nextStage: { name: "X" } });
  });

  it.each([
    ["running", "starting", null, "启动"], ["running", "starting", "unreconciled", "对账"],
    ["running", "running", null, "运行中"], ["waiting_human", "waiting_human", null, "人工"],
    ["waiting_human", "waiting_human", "parked", "上限"], ["waiting_timer", "waiting_timer", null, "定时"],
    ["awaiting_delivery", "awaiting_delivery", null, "补交付"], ["awaiting_delivery", "awaiting_delivery", "error", "报错"],
    ["blocked", "running", null, "权限"], ["blocked", "running", "transport", "通信"],
  ] as const)("patches safe fields while %s / %s stays open (%s)", async (state, status, flag, _message) => {
    const f = await setup();
    expect((await f.start()).status).toBe(200);
    const run = f.runs()[0]!;
    f.store.runs.updateStageRun(run.id, { status, updated_at: "open", ...(flag === "unreconciled" ? { spawn_nonce: "n", unreconciled_nonce: "n" } : {}),
      ...(flag === "parked" ? { auto_reject_parked: 1 } : {}), ...(flag === "error" ? { error: "执行失败" } : {}),
      ...(flag === "transport" ? { paseo_unreachable_at: "offline" } : {}) });
    f.store.tasks.updateTask(f.id, { workflow_state: state, updated_at: "open" });
    const [a, b, c] = f.editStages();
    expect((await f.edit(arrange([{ ...a!, promptTemplate: "New role" }, c!, b!]), { maxRejects: 9 })).status).toBe(200);
    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    expect(await f.preview()).toMatchObject({ canMigrate: true, hasChanges: true, skippedItems: [], stageDiff: [
      expect.objectContaining({ promptDiff: { before: "", after: "New role" } }), expect.any(Object), expect.any(Object),
    ], blockingReasons: [] });
    const response = await f.confirm("not-a-plan");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, hasChanges: true, nextStage: { name: "A" },
      warnings: expect.arrayContaining([expect.stringMatching(/不会被中断或热改/)]),
    });
    f.store.runs.updateStageRun(run.id, { last_message: "refreshed", updated_at: "heartbeat" });
    f.store.tasks.updateTask(f.id, { updated_at: "heartbeat" });
    const [task, runs] = [f.task(), f.runs()];
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.task()).toMatchObject({ workflow_state: state, current_run_id: task.current_run_id, max_rejects: 9, auto_reject_count: task.auto_reject_count });
    expect(f.runs()).toEqual(runs);
    expect(f.stages().map((stage) => [stage.name, stage.prompt_template])).toEqual([
      ["A", "New role"], ["C", ""], ["B", ""],
    ]);
    expect(f.session.creates).toHaveLength(0);
    expect(f.session.sends).toHaveLength(0);
  });

  it("rejects an explicit scope and a mismatched token, then invalidates the used plan", async () => {
    const f = await setup();
    expect((await f.edit(f.editStages().map(stage => ({ ...stage, promptTemplate: "v2" })))).status).toBe(200);
    const plan = await f.preview();
    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    for (const response of [
      await f.request(`${f.taskPath}/template-migration/preview`, "POST", { scope: "full" }),
      await f.request(`${f.taskPath}/template-migration`, "POST", { planToken: plan.planToken, scope: "prompts_only" }),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "bad_field" } });
    }
    const wrong = await f.confirm(`wp1_${"ab".repeat(32)}`);
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    const after = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    const stale = await f.confirm(plan.planToken);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(after);
  });

  it.each([
    ["template", "migration_stale_plan"], ["prompt migration", "migration_stale_plan"],
    ["closed", "migration_task_closed"], ["completed", "migration_task_completed"],
  ] as const)("invalidates a plan after %s changes (%s)", async (change, code) => {
    const f = await setup();
    expect((await f.edit(f.editStages().map(stage => ({ ...stage, promptTemplate: "v2" })))).status).toBe(200);
    const plan = await f.preview();
    expect(plan.canMigrate).toBe(true);
    if (change === "template") expect((await f.edit(f.editStages().map(stage => ({ ...stage, promptTemplate: "v3" })))).status).toBe(200);
    if (change === "prompt migration") expect((await f.confirm(plan.planToken)).status).toBe(200);
    if (change === "closed") expect((await f.request(`${f.taskPath}/close`, "POST", { expectedRunId: null, reason: "Closed meanwhile" })).status).toBe(200);
    if (change === "completed") f.store.tasks.updateTask(f.id, { status: "done", workflow_state: "completed", updated_at: "completed" });
    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    const stale = await f.confirm(plan.planToken);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
    expect(f.session.creates).toHaveLength(0);
  });

  it.each(["closed", "completed", "unbound", "removed template"])("rejects a blocked task (%s) before considering the token", async (state) => {
    const f = await setup();
    const [a, b, c] = f.editStages();
    const configured = [{ ...a!, promptTemplate: "v2" }, b!, c!];
    let taskId = f.id;
    let code: string;
    if (state === "closed") {
      expect((await f.request(`${f.taskPath}/close`, "POST", { expectedRunId: null, reason: "Closed" })).status).toBe(200);
      code = "migration_task_closed";
    } else if (state === "completed") {
      f.store.tasks.updateTask(f.id, { status: "done", workflow_state: "completed", updated_at: "completed" });
      code = "migration_task_completed";
    } else if (state === "unbound") {
      const { task } = await (await f.request("/tasks", "POST", { projectId: f.task().project_id, templateId: f.template.id, title: "Unbound" })).json();
      taskId = task.id;
      code = "migration_not_bound";
    } else code = "migration_template_unavailable";
    expect((await f.edit(arrange(configured))).status).toBe(200);
    if (state === "removed template") f.store.templates.deleteWorkflowTemplate(f.template.id, { actorType: "human", actorName: "负责人", actorTokenId: null, entry: "human_rest" });
    const path = `/tasks/${taskId}/template-migration`;
    const snapshot = () => [f.store.tasks.getTask(taskId), f.store.workflow.listTaskStages(taskId), f.store.runs.listStageRuns(taskId), f.store.collaboration.listActivity(taskId)];
    const before = snapshot();
    const preview = await f.request(`${path}/preview`, "POST", {});
    expect(await preview.json()).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null, blockingReasons: [{ code }] });
    const confirm = await f.request(path, "POST", { planToken: "not-a-plan" });
    expect(confirm.status).toBe(409);
    expect(await confirm.json()).toMatchObject({ error: { code } });
    expect(snapshot()).toEqual(before);
  });

  it("skips an ambiguous stage and applies the prompt change to the uniquely matched stage", async () => {
    const f = await setup();
    const [a, b, c] = f.editStages();
    f.store.db.prepare("UPDATE task_stages SET source_stage_id = NULL WHERE id = ?").run(f.stages()[1]!.id);
    expect((await f.edit(arrange([{ ...a!, promptTemplate: "v2" }, b!, c!, { ...human, name: b!.name }]))).status).toBe(200);
    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, skippedItems: expect.arrayContaining([expect.objectContaining({ code: "migration_ambiguous_mapping" })]) });
    expect((await f.confirm("not-a-plan")).status).toBe(409);
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.stages().map((stage) => stage.prompt_template)).toEqual(["v2", "", ""]);
    expect(f.stages()[1]?.name).toBe("B");
  });

  it.each([{ status: "done" }, { workflow_state: "completed" }] as const)("rejects already finished task: %o", async (patch) => {
    const f = await setup();
    f.store.tasks.updateTask(f.id, { ...patch, updated_at: "finished" });
    expect(await f.preview()).toMatchObject({ taskCategory: "completed", canMigrate: false, blockingReasons: [{ code: "migration_task_completed" }] });
  });

  it.each(["template", "launch", "unlock"])("invalidates the plan after a %s change, with no writes or duplicate dispatch", async (change) => {
    const f = await setup();
    const nextStages = arrange([...f.editStages(), { ...human, name: "X" }]);
    expect((await f.edit(nextStages)).status).toBe(200);
    const plan = await f.preview();
    expect(plan.canMigrate).toBe(true);
    if (change === "template") expect((await f.edit(arrange(f.store.templates.listWorkflowStages(f.template.id).map((stage) => ({ ...human, id: stage.id, name: stage.name, autoAdvance: Boolean(stage.auto_advance) }))))).status).toBe(200);
    if (change === "launch") expect((await f.start()).status).toBe(200);
    if (change === "unlock") {
      const peer = await f.create("下游");
      expect((await f.request(`${f.taskPath}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: f.stages()[0]!.id })).status).toBe(201);
    }
    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    const response = await f.confirm(plan.planToken);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
  });

  it("protects unlock references and remaps a kept stage to its active replacement", async () => {
    const f = await setup();
    const peer = await f.create("下游任务");
    const source = f.stages()[1]!;
    expect((await f.request(`${f.taskPath}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: source.id })).status).toBe(201);
    const [a, b, c] = f.editStages();
    expect((await f.edit(arrange([a!, c!]))).status).toBe(200);
    expect(await f.preview()).toMatchObject({ canMigrate: false, blockingReasons: [{ code: "migration_unlock_stage_broken" }], affectedUnlockLinks: [{ targetTaskId: peer, targetTaskTitle: "下游任务", previousStageName: "B", nextStageName: "B", compatible: true }] });
    const fresh = f.store.templates.listWorkflowStages(f.template.id);
    expect(fresh.map(({ id }) => id)).not.toContain(b!.id);
    // Use a second task whose referenced stage has not been deleted.
    const survivor = f.stages()[0]!;
    const link = f.store.tasks.listTaskLinks(f.id)[0]!;
    f.store.tasks.updateOwnedTaskLink(f.id, link.id, "blocks", survivor.id);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, affectedUnlockLinks: [{ targetTaskId: peer, previousStageName: "A", nextStageName: "A", compatible: true }] });
    const response = await f.confirm(plan.planToken);
    expect(response.status).toBe(200);
    const result = await response.json() as { stages: TaskStageDto[] };
    expect(f.store.tasks.getTaskLink(link.id)?.unlock_stage_id).toBe(result.stages[0]!.id);
  });

  it("refuses a follower when a delivered stage had never created a worktree", async () => {
    const f = await setup(["A", "B"], true, true);
    f.session.createdWorkspaceId = null;
    expect((await f.start()).status).toBe(200);
    const runId = f.runs()[0]!.id;
    await f.engine.deliverStage(f.id, runId, { kind: "agent", name: "旧流程", stageRunId: runId }, { summary: "本地交付" });
    const [a, b] = f.editStages();
    expect((await f.edit(arrange([a!, { ...b, kind: "agent", provider: a!.provider, connectionId: a!.connectionId, cwd: a!.cwd }]))).status).toBe(200);
    expect(await f.preview()).toMatchObject({ canMigrate: false, blockingReasons: [{ code: "migration_workspace_broken", message: expect.stringContaining("A") }] });
  });

  it("reuses a delivered owner's worktree and preserves the original stage name in run history", async () => {
    const f = await setup(["A 旧名", "B"], true, true);
    f.session.createdWorkspaceId = "ws_original";
    expect((await f.start()).status).toBe(200);
    const runId = f.runs()[0]!.id;
    expect(f.session.creates[0]?.options.worktree?.mode).toBe("branch-off");
    await f.engine.deliverStage(f.id, runId, { kind: "agent", name: "交付 Agent", stageRunId: runId }, { summary: "A 的交付" });
    const [a, b] = f.editStages();
    expect((await f.edit(arrange([{ ...a, name: "A 新名" }, { ...b, kind: "agent", provider: a!.provider, connectionId: a!.connectionId, cwd: a!.cwd }]))).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, nextStage: { name: "B" } });
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.session.creates).toHaveLength(1);
    expect((await f.request(`${f.taskPath}/stages/${f.stages()[0]!.id}/approve`, "POST", { expectedRunId: runId })).status).toBe(200);
    expect(f.session.creates).toHaveLength(2);
    expect(f.session.creates[1]?.options.workspaceId).toBe("ws_original");
    expect(f.session.creates[1]?.options.worktree).toBeUndefined();
    const started = f.session.creates[1]!.options;
    expect(started.prompt).not.toMatch(/<task-history|A 旧名|A 的交付/);
    const history = await f.app.request(`http://localhost/api/agent/v1/tasks/${f.id}/runs/${runId}`, {
      headers: { authorization: `Bearer ${started.env!.FOLIO_TOKEN}` },
    });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({ run: { stageName: "A 旧名", deliverySummary: "A 的交付" } });
  });

  it.each([
    ["/repo-new", null, false], ["/repo-new", "/repo/", false],
    ["/repo-new", null, true], ["/repo-new", "/repo/", true],
    ["", null, false], ["", null, true],
  ] as const)("reuses the delivered worktree after a default cwd change to '%s' with new stage cwd %s (respawn: %s)", async (defaultCwd, cwd, respawn) => {
    const f = await setup(["A", "B"], true, true, null, respawn);
    await f.deliverWorkspaceOwner();
    const launches = respawn ? 2 : 1;
    expect((await f.request(`/projects/${f.task().project_id}`, "PATCH", { defaultCwd })).status).toBe(200);
    const [a, b] = f.editStages();
    expect((await f.edit([{ ...a, cwd }, { ...b, kind: "agent", provider: a!.provider, connectionId: a!.connectionId, cwd }])).status).toBe(200);
    const plan = await f.preview();
    expect(plan).toMatchObject({ canMigrate: true, nextStage: { name: "B" } });
    const originalRuns = f.runs();
    expect((await f.confirm(plan.planToken)).status).toBe(200);
    expect(f.session.creates).toHaveLength(launches);
    expect(f.runs()).toEqual(originalRuns);
    expect((await f.request(`${f.taskPath}/stages/${f.stages()[0]!.id}/approve`, "POST", { expectedRunId: originalRuns[0]!.id })).status).toBe(200);
    expect(f.task().workflow_state).toBe("running");
    await expect.poll(() => f.runs().find(({ id }) => id === f.task().current_run_id)?.status).toBe("running");
    const nextRun = f.runs().find(({ id }) => id === f.task().current_run_id);
    expect(nextRun).toMatchObject({ paseo_workspace_id: "ws_original" });
    expect(f.runs()).toHaveLength(originalRuns.length + 1);
    expect(f.session.creates).toHaveLength(launches + 1);
    if (cwd !== "/repo/") expect(f.session.creates[launches]?.options).toMatchObject({ workspaceId: "ws_original" });
    expect(f.session.creates[launches]?.options.worktree).toBeUndefined();
    expect(f.store.workflow.getTaskStage(f.task().current_stage_id!)?.name).toBe(plan.nextStage?.name);
  });

  it.each([
    ["follower cwd", false], ["owner cwd", false], ["host", false],
    ["follower cwd", true], ["host", true], ["worktree cwd", true],
  ] as const)("rejects a worktree continuation across an explicit %s change without affecting the task (respawn: %s)", async (change, respawn) => {
    const f = await setup(["A", "B"], true, true, null, respawn);
    await f.deliverWorkspaceOwner();
    const defaultCwd = change === "worktree cwd" ? WORKTREE_CWD : "/repo-new";
    expect((await f.request(`/projects/${f.task().project_id}`, "PATCH", { defaultCwd })).status).toBe(200);
    let connectionId = f.connectionId;
    if (change === "host") {
      const result = await f.request("/connections", "POST", { name: "另一台 Paseo", url: "ws://127.0.0.1:6768/ws" });
      expect(result.status).toBe(201);
      connectionId = (await result.json()).connection.id;
    }
    const [a, b] = f.editStages();
    const follower = { ...b, kind: "agent", provider: a!.provider, connectionId: a!.connectionId };
    expect((await f.edit([a!, follower])).status).toBe(200);
    const previousPlan = await f.preview();
    expect(previousPlan.canMigrate).toBe(true);
    expect((await f.edit([
      { ...a, connectionId, cwd: change === "owner cwd" ? defaultCwd : null },
      { ...follower, connectionId, cwd: change === "follower cwd" || change === "worktree cwd" ? defaultCwd : null },
    ])).status).toBe(200);

    const before = [f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)];
    const conflict = await f.preview();
    if (change === "owner cwd" || change === "host") expect(conflict).toMatchObject({ canMigrate: true });
    else expect(conflict).toMatchObject({ canMigrate: false, planToken: null, nextStage: { name: "B" }, blockingReasons: [{ code: "migration_workspace_broken" }] });
    const stale = await f.confirm(previousPlan.planToken);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    const blocked = await f.confirm("not-a-plan");
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "migration_stale_plan" } });
    expect([f.task(), f.stages(), f.runs(), f.store.collaboration.listActivity(f.id)]).toEqual(before);
    expect(f.session.creates).toHaveLength(respawn ? 2 : 1);
  });

  it.each([false, true])("uses only provable legacy worktree origin data (respawn: %s)", async (respawn) => {
    const f = await setup(["A", "B"], true, true, null, respawn);
    const runId = await f.deliverWorkspaceOwner();
    // Existing databases gain the column with NULL; nothing reconstructs a lost source directory.
    f.store.runs.updateStageRun(runId, { workspace_creation_cwd: null, updated_at: f.store.runs.getStageRun(runId)!.updated_at });
    const [a, b] = f.editStages();
    const cwd = respawn ? WORKTREE_CWD : "/repo";
    expect((await f.edit([{ ...a, cwd }, { ...b, kind: "agent", provider: a!.provider, connectionId: a!.connectionId, cwd }])).status).toBe(200);
    expect(await f.preview()).toMatchObject({ canMigrate: true, nextStage: { name: "B" } });
  });
});
