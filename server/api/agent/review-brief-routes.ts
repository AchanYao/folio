import type { Context, Hono } from "hono";
import type { FolioActor } from "../../actors.js";
import {
  acceptTaskByAdmin,
  decideReviewBrief,
  getActiveTaskReviewBriefDetail,
  getTaskReviewBrief,
  listTaskReviewBriefSummaries,
  rejectUnstagedTaskByAdmin,
  submitReviewBrief,
  updateReviewBriefAnnotationStatus,
} from "../../domain/review-briefs.js";
import { presentSetupProposal } from "../../domain/setup-proposal.js";
import { buildEffectivePoolContext, presentResourceResumeForTask, presentSlotWait, presentStageResources } from "../../domain/stage-slot.js";
import { readStageStopReason } from "../../domain/stage-stop.js";
import { humanAcceptanceAction, observedPermissions } from "../../domain/workflow/rules.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { FolioAppOptions } from "../human/context.js";
import { presentTask } from "../present.js";
import { requireTaskAccess } from "./ops.js";

type AgentRouteEnv = { Variables: { folioActor: FolioActor } };

function actorOf<E extends AgentRouteEnv>(c: Context<E>): FolioActor {
  return c.get("folioActor");
}

function readJson(c: Context): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function parseRevQuery(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw httpError(400, "bad_field", "review_brief.bad_rev");
  const rev = Number(raw);
  if (!Number.isSafeInteger(rev)) throw httpError(400, "bad_field", "review_brief.bad_rev");
  return rev;
}

function parseFilterQuery(raw: string | undefined): "all" | "open" | "addressed" {
  if (raw === undefined || raw === "") return "all";
  if (raw === "all" || raw === "open" || raw === "addressed") return raw;
  throw httpError(400, "bad_field", "review_brief.bad_filter");
}

export type AgentReviewBriefOptions = Pick<FolioAppOptions, "store" | "bridge" | "secrets" | "engine">;

export function presentAgentTaskDetailExtensions(
  opts: AgentReviewBriefOptions,
  task: TaskRow,
  stages: TaskStageRow[],
  currentStage: TaskStageRow | null,
  currentRun: StageRunRow | null,
  actor?: FolioActor,
) {
  const store = opts.store;
  const secrets = opts.secrets.allValues();
  const proposal = store.setupProposals.latestSetupProposal(task.id);
  let acceptanceAction = humanAcceptanceAction(store, task, stages, currentRun);
  if (acceptanceAction && actor?.kind === "agent") {
    if (acceptanceAction.kind === "accept_task") {
      if (!actor.permissionSet.has("tasks:accept")) acceptanceAction = null;
    } else if (acceptanceAction.kind === "approve_final_stage") {
      const approvableRun = Boolean(
        currentRun
        && (
          (currentRun.kind === "delay" && currentRun.status === "waiting_timer")
          || currentRun.kind === "human_only"
          || currentRun.status === "waiting_human"
        ),
      );
      const needsStagePerm = currentRun?.kind === "delay" ? "workflow:write" : "workflow:approve_human";
      if (!approvableRun || !actor.permissionSet.has("tasks:accept") || !actor.permissionSet.has(needsStagePerm)) {
        acceptanceAction = null;
      }
    }
  } else if (acceptanceAction && actor?.kind === "run") {
    acceptanceAction = null;
  }
  const canReadPools = actor?.kind === "agent" && actor.permissionSet.has("config:read");
  const stageResources: Record<string, NonNullable<ReturnType<typeof presentStageResources>>> = {};
  if (canReadPools) {
    const poolCtx = buildEffectivePoolContext(store);
    for (const stage of stages) {
      const readout = presentStageResources(store, task, stage, currentRun, poolCtx);
      if (readout) stageResources[stage.id] = readout;
    }
  }
  return {
    acceptanceAction,
    stageStopReason: readStageStopReason(store, task, currentStage, currentRun, secrets),
    ...(currentRun?.timeout_escalated_at ? { paseoPermissionPending: observedPermissions(store, currentRun).length > 0 } : {}),
    setupProposal: proposal ? presentSetupProposal(store, proposal, { redactResources: !canReadPools }) : null,
    activeBrief: getActiveTaskReviewBriefDetail(store, task.id),
    briefs: listTaskReviewBriefSummaries(store, task.id),
    slotWait: canReadPools ? presentSlotWait(store, task, opts.engine.slotWaitEligibility()) : null,
    stageResources,
    resourceResume: presentResourceResumeForTask(store, opts.bridge, task, currentRun),
  };
}

export function mountAgentReviewBriefRoutes<E extends AgentRouteEnv>(
  app: Hono<E>,
  opts: AgentReviewBriefOptions,
): void {
  const knownSecrets = () => [...opts.secrets.allValues(), ...opts.bridge.knownSecrets()];
  const serviceCtx = {
    store: opts.store,
    bridge: opts.bridge,
    engine: opts.engine,
    knownSecrets,
  };

  app.get("/api/agent/v1/tasks/:id/briefs", (c) => {
    const actor = actorOf(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    return c.json({
      briefs: listTaskReviewBriefSummaries(opts.store, task.id),
      activeBrief: getActiveTaskReviewBriefDetail(opts.store, task.id),
    });
  });

  app.get("/api/agent/v1/tasks/:id/briefs/:briefId", (c) => {
    const actor = actorOf(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    const brief = getTaskReviewBrief(opts.store, task.id, {
      briefId: c.req.param("briefId"),
      rev: parseRevQuery(c.req.query("rev")),
      annotationFilter: parseFilterQuery(c.req.query("annotationFilter")),
    });
    return c.json({ brief });
  });

  app.post("/api/agent/v1/tasks/:id/briefs", async (c) => {
    const actor = actorOf(c);
    const body = await readJson(c);
    const task = requireTaskAccess(opts.store, c.req.param("id"), actor);
    const result = submitReviewBrief(opts.store, task.id, actor, body, knownSecrets());
    return c.json(result, 201);
  });

  app.post("/api/agent/v1/tasks/:id/briefs/:briefId/decide", async (c) => {
    const actor = actorOf(c);
    if (actor.kind === "run") throw httpError(403, "forbidden", "review_brief.decide_forbidden");
    const body = await readJson(c);
    const result = await decideReviewBrief(serviceCtx, c.req.param("id"), c.req.param("briefId"), actor, body);
    return c.json({
      brief: result.brief,
      task: presentTask(result.task),
      commentId: result.commentId,
      createdAnnotations: result.createdAnnotations,
      ...(result.continuation ? { continuation: result.continuation } : {}),
      ...(result.notification ? { notification: result.notification } : {}),
    });
  });

  app.patch("/api/agent/v1/tasks/:id/briefs/:briefId/annotations/:annId", async (c) => {
    const actor = actorOf(c);
    if (actor.kind === "run") throw httpError(403, "forbidden", "review_brief.annotation_update_forbidden");
    const body = await readJson(c);
    const result = updateReviewBriefAnnotationStatus(
      opts.store,
      c.req.param("id"),
      c.req.param("briefId"),
      c.req.param("annId"),
      actor,
      body,
    );
    return c.json(result);
  });

  app.post("/api/agent/v1/tasks/:id/accept", async (c) => {
    const actor = actorOf(c);
    if (actor.kind === "run") throw httpError(403, "human_accept_required", "review_brief.admin_accept_run_forbidden");
    const body = await readJson(c);
    const task = await acceptTaskByAdmin(serviceCtx, c.req.param("id"), actor, body);
    return c.json({ task: presentTask(task) });
  });

  app.post("/api/agent/v1/tasks/:id/reject-unstaged", async (c) => {
    const actor = actorOf(c);
    if (actor.kind === "run") throw httpError(403, "forbidden", "review_brief.admin_reject_unstaged_run_forbidden");
    const body = await readJson(c);
    const task = rejectUnstagedTaskByAdmin(opts.store, c.req.param("id"), actor, body);
    return c.json({ task: presentTask(task) });
  });
}
