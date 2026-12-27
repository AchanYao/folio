import type { Hono } from "hono";
import { FOLIO_LANGUAGE_HEADER, MAX_JSON_BYTES } from "@shared/dto/common.js";
import { isStageTimeoutSeconds, type StageTimeoutDiagnosticResponseDto } from "@shared/stage-timeout.js";
import type { AdminOptions } from "../agent/admin.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { observedPermissions } from "../../domain/workflow/rules.js";
import { startTask } from "../../domain/tasks/service.js";
import { rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "../../domain/template-migration.js";
import { parseTaskStagePolicy } from "../../domain/templates/stages.js";
import { createOrReuseSetupTask } from "../../domain/setup-task.js";
import { applySetupProposal, retrySetupProposal } from "../../domain/setup-proposal.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { optionalNextAction, requiredRunId, text } from "../../http/validate.js";
import { requestLanguage } from "../../i18n.js";
import { presentTask, presentTaskStage, presentTaskStages } from "../present.js";
import { readBody, readStrictBody, requireHuman, requireTask, type AppEnv, type FolioAppOptions } from "./context.js";
import { linkStages } from "./links.js";

const DEFAULT_TIMEOUT_DIAGNOSTIC_TIMEOUT_MS = 5_000;

async function readDiagnosticWithTimeout(
  work: Promise<StageTimeoutDiagnosticResponseDto>,
  timeoutMs: number,
): Promise<StageTimeoutDiagnosticResponseDto> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<StageTimeoutDiagnosticResponseDto>((resolve) => {
        timer = setTimeout(() => resolve({ available: false, reason: "unavailable", diagnostic: null }), timeoutMs);
      }),
    ]);
  } catch {
    return { available: false, reason: "unavailable", diagnostic: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function candidateIndexOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "stage.candidate_index_invalid");
  }
  return value;
}

function extendSecondsOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isStageTimeoutSeconds(value)) {
    throw httpError(400, "bad_field", "stage.delay_seconds_invalid");
  }
  return value;
}

export function mountHumanWorkflowApi(app: Hono<AppEnv>, opts: AdminOptions & Pick<FolioAppOptions, "demo" | "timeoutDiagnosticTimeoutMs">): void {
  app.post("/api/tasks/:id/setup-proposal/apply", async (c) => {
    const actor = requireHuman(c, opts.store);
    const result = await applySetupProposal(opts.store, opts.engine, c.req.param("id"), await readBody(c), actor);
    return c.json(result);
  });

  app.post("/api/tasks/:id/setup-proposal/retry", async (c) => {
    const actor = requireHuman(c, opts.store);
    const result = await retrySetupProposal(opts.store, opts.engine, c.req.param("id"), await readBody(c), actor);
    return c.json(result);
  });

  app.post("/api/tasks/:id/stage-wait", async (c) => {
    const actor = requireHuman(c, opts.store);
    return c.json(await opts.engine.declareStageWait(c.req.param("id"), actor, await readBody(c)));
  });

  app.post("/api/tasks/:id/stage-wait/cancel", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readBody(c);
    const expected = body.expectedRunId;
    return c.json(await opts.engine.cancelStageWait(c.req.param("id"), actor, typeof expected === "string" || expected === null ? expected : undefined));
  });

  app.get("/api/tasks/:id/stages", (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    return c.json({ stages: linkStages(opts.store, task.id) });
  });

  app.post("/api/tasks/:id/start", async (c) => {
    const actor = requireHuman(c, opts.store);
    const id = c.req.param("id");
    requireTask(opts.store, id);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    // Humans cannot customize an unbound start today; only let a bound task hit the explicit
    // start_custom_bound error instead of silently ignoring requested custom stages.
    const bound = opts.store.workflow.taskHasStages(id);
    const task = await startTask(opts, { kind: "human", name: actor.name }, id, body, bound ? { allowCustom: true } : undefined);
    return c.json({ task: presentTask(task) });
  });

  app.post("/api/setup-task", async (c) => {
    const actor = requireHuman(c, opts.store);
    const header = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const language = header.explicit ? header.language : "zh-CN";
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, { kind: "human", name: actor.name }, body, language);
    return c.json({ ...outcome, task: presentTask(outcome.task) }, outcome.created ? 201 : 200);
  });

  app.post("/api/tasks/:id/template-migration/preview", async (c) => {
    requireHuman(c, opts.store);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    rejectRetiredResourceFields(body);
    return c.json(previewTaskTemplateMigration(opts.store, c.req.param("id"), body.scope, request.explicit ? request.language : undefined));
  });

  app.post("/api/tasks/:id/template-migration", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    rejectRetiredResourceFields(body);
    const result = migrateTaskTemplate(opts.store, c.req.param("id"), body.planToken, actor, body.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return c.json({ task: presentTask(result.task), stages: presentTaskStages(opts.store, result.stages) });
  });

  app.post("/api/tasks/:id/stages/:stageId/approve", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
    const nextAction = optionalNextAction(body.nextAction);
    const expectedRunId = requiredRunId(body.expectedRunId);
    await opts.engine.approveStage(task.id, c.req.param("stageId"), { kind: "human", name: actor.name }, { summary, nextAction, expectedRunId });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/stages/:stageId/reject", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const expectedRunId = requiredRunId(body.expectedRunId);
    const expectedUnreconciled = body.expectedUnreconciled;
    if (expectedUnreconciled !== undefined && typeof expectedUnreconciled !== "boolean") {
      throw httpError(400, "bad_field", "stage.send_back_draft_pending_boolean");
    }
    if (task.current_stage_id !== c.req.param("stageId")) {
      throw httpError(409, "not_current", "stage.send_back_current_only");
    }
    const targetStageId = body.targetStageId === undefined || body.targetStageId === null || body.targetStageId === ""
      ? c.req.param("stageId")
      : text(body.targetStageId, "打回阶段", 1, 80);
    const candidateIndex = candidateIndexOf(body.candidateIndex);
    if (candidateIndex !== undefined) {
      const current = opts.store.workflow.getActiveTaskStage(c.req.param("stageId"));
      if (targetStageId !== c.req.param("stageId") || current?.kind !== "agent") {
        throw httpError(400, "bad_field", "stage.candidate_index_current_only");
      }
    }
    const reason = text(body.reason, "打回原因", 1, 4000);
    const nextAction = optionalNextAction(body.nextAction);
    await opts.engine.rejectStage(task.id, targetStageId, { kind: "human", name: actor.name }, {
      reason, nextAction, expectedRunId, expectedUnreconciled, ...(candidateIndex === undefined ? {} : { candidateIndex }),
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.get("/api/tasks/:id/stages/:stageId/timeout/diagnostics", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const stageId = c.req.param("stageId");
    const stage = opts.store.workflow.getActiveTaskStage(stageId);
    const run = task.current_run_id ? opts.store.runs.getStageRun(task.current_run_id) : null;
    const requestedRunId = c.req.query("runId")?.trim();
    if (
      !stage
      || stage.task_id !== task.id
      || stage.kind !== "agent"
      || task.current_stage_id !== stageId
      || !run
      || run.task_stage_id !== stageId
      || run.kind !== "agent"
      || (requestedRunId !== undefined && requestedRunId !== "" && requestedRunId !== run.id)
    ) {
      throw httpError(409, "stale_run", "workflow.run_not_current");
    }
    if (
      run.status !== "running"
      || !run.timeout_escalated_at
      || run.auto_reject_parked === 1
      || task.workflow_state !== "running"
      || run.paseo_unreachable_at != null
      || observedPermissions(opts.store, run).length > 0
    ) {
      throw httpError(409, "timeout_not_active", "workflow.timeout_not_active");
    }
    if (opts.demo) {
      return c.json<StageTimeoutDiagnosticResponseDto>({ available: false, reason: "demo_mode", diagnostic: null });
    }
    if (!run.connection_id || !run.paseo_agent_id || run.paseo_endpoint_generation == null) {
      return c.json<StageTimeoutDiagnosticResponseDto>({ available: false, reason: "unavailable", diagnostic: null });
    }
    const timeoutMs = opts.timeoutDiagnosticTimeoutMs ?? DEFAULT_TIMEOUT_DIAGNOSTIC_TIMEOUT_MS;
    const response = await readDiagnosticWithTimeout(
      opts.bridge.readTimeoutDiagnosticSnapshot({
        connectionId: run.connection_id,
        agentId: run.paseo_agent_id,
        activeRunningSince: run.active_running_since ?? run.started_at,
        now: new Date(),
        expectedEndpointGeneration: run.paseo_endpoint_generation,
      }),
      timeoutMs,
    );
    return c.json<StageTimeoutDiagnosticResponseDto>(response);
  });

  app.post("/api/tasks/:id/stages/:stageId/timeout/snooze", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const expectedRunId = text(body.expectedRunId, "运行", 1, 80);
    const extendSeconds = extendSecondsOf(body.extendSeconds);
    await opts.engine.snoozeTimeout(task.id, c.req.param("stageId"), { kind: "human", name: actor.name }, {
      expectedRunId, ...(extendSeconds === undefined ? {} : { extendSeconds }),
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/reject-count/reset", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    return c.json({ task: presentTask(opts.engine.resetRejectCount(c.req.param("id"), actor, body.reason)) });
  });

  app.post("/api/tasks/:id/resource-resume/reconcile", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const result = await opts.engine.reconcileUnknownResume(c.req.param("id"), actor.name, body);
    return c.json({ task: presentTask(result.task), outcome: result.outcome });
  });

  app.patch("/api/tasks/:id/stages/:stageId", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const stage = opts.store.workflow.getActiveTaskStage(c.req.param("stageId"));
    if (!stage || stage.task_id !== task.id) throw httpError(404, "not_found", "stage.not_found");
    const patch = parseTaskStagePolicy(body, stage.kind);
    opts.store.workflow.patchTaskStagePolicy(stage.id, { ...patch, updated_at: new Date().toISOString() });
    const saved = opts.store.workflow.getTaskStage(stage.id);
    if (!saved) throw httpError(404, "not_found", "stage.not_found");
    const roleNames = opts.store.roles.listRoleNamesByIds([saved.role_id]);
    return c.json({ stage: presentTaskStage(saved, roleNames) });
  });
}