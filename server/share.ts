import { randomBytes } from "node:crypto";
import {
  SHARE_MAX_MS,
  SHARE_MIN_MS,
  SHARE_PRESETS,
  type ShareCommentView,
  type ShareLinkMeta,
  type ShareLinkStatus,
  type SharePreset,
  type ShareStageView,
  type ShareView,
} from "@shared/share-link.js";
import { hashToken, newId } from "./crypto.js";
import type { TaskShareLinkRow } from "./store/shares.js";
import type { TaskStageRow } from "./store/workflow.js";
import type { StageRunRow } from "./store/stage-runs.js";
import type { TaskRow } from "./store/tasks.js";
import type { CommentRow } from "./store/collaboration.js";
import { HttpError } from "./errors.js";

const TOKEN_PREFIX = "fsh_";

export function newShareToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function newShareId(): string {
  return newId("shr");
}

export function shareUnavailable(): HttpError {
  return new HttpError(404, "not_found", "这条分享链接不可用。", undefined, "This share link is unavailable.");
}

export function shareDisabled(): HttpError {
  return new HttpError(403, "share_disabled", "未启用站点口令，不能使用分享链接。", undefined, "Share links are unavailable until a site passphrase is set.");
}

export function resolveShareExpiry(body: { preset?: unknown; expiresAt?: unknown }, now: number): string {
  const hasPreset = body.preset !== undefined;
  const hasCustom = body.expiresAt !== undefined;
  if (hasPreset === hasCustom) {
    throw new HttpError(400, "bad_expiry", "请指定一种有效期。", undefined, "Choose one expiry.");
  }
  if (hasPreset) {
    if (typeof body.preset !== "string" || !Object.hasOwn(SHARE_PRESETS, body.preset)) {
      throw new HttpError(400, "bad_expiry", "请指定一种有效期。", undefined, "Choose one expiry.");
    }
    return new Date(now + SHARE_PRESETS[body.preset as SharePreset]).toISOString();
  }
  if (typeof body.expiresAt !== "string" || !body.expiresAt.trim()) {
    throw new HttpError(400, "bad_expiry", "到期时间格式不正确。", undefined, "The expiry time is not a valid date.");
  }
  const at = parseUtcExpiry(body.expiresAt);
  if (at === null) {
    throw new HttpError(400, "bad_expiry", "到期时间格式不正确。", undefined, "The expiry time is not a valid date.");
  }
  const delta = at - now;
  if (delta < SHARE_MIN_MS || delta > SHARE_MAX_MS) {
    throw new HttpError(400, "bad_expiry", "分享链接的有效期须在 10 分钟到 30 天之间。", undefined, "A share link must last between 10 minutes and 30 days.");
  }
  return new Date(at).toISOString();
}

function parseUtcExpiry(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number(match[7] ?? "0");
  const at = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const date = new Date(at);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
    || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
    || date.getUTCMilliseconds() !== millisecond) return null;
  return at;
}

export function booleanFlag(value: unknown, label: string, english: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", label, undefined, english);
  return value;
}

function shareLinkStatus(row: TaskShareLinkRow, now: number): ShareLinkStatus {
  if (row.revoked_at) return "revoked";
  if (Date.parse(row.expires_at) <= now) return "expired";
  return "active";
}

export function presentShareLink(row: TaskShareLinkRow, now: number): ShareLinkMeta {
  return {
    id: row.id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    includeComments: row.include_comments === 1,
    includeWorkflow: row.include_workflow === 1,
    status: shareLinkStatus(row, now),
  };
}

function latestRun(runs: StageRunRow[], stageId: string): StageRunRow | null {
  let best: StageRunRow | null = null;
  for (const run of runs) {
    if (run.task_stage_id !== stageId) continue;
    if (!best || run.attempt > best.attempt || (run.attempt === best.attempt && run.updated_at >= best.updated_at)) best = run;
  }
  return best;
}

export function presentShareView(task: TaskRow, stages: TaskStageRow[], runs: StageRunRow[], comments: CommentRow[], link: TaskShareLinkRow): ShareView {
  const includeWorkflow = link.include_workflow === 1;
  const includeComments = link.include_comments === 1;
  const current = stages.find((stage) => stage.id === task.current_stage_id) ?? null;
  const stageViews: ShareStageView[] = stages.map((stage) => {
    const run = latestRun(runs, stage.id);
    const view: ShareStageView = {
      position: stage.position,
      name: stage.name,
      status: stage.status,
      isCurrent: stage.id === task.current_stage_id,
      latestRun: run ? {
        attempt: run.attempt,
        status: run.status,
        startedAt: run.started_at,
        finishedAt: run.finished_at,
        updatedAt: run.updated_at,
        wakeAt: run.wake_at,
        deliverySummary: run.delivery_summary,
      } : null,
    };
    if (includeWorkflow) {
      view.kind = stage.kind;
      view.autoAdvance = stage.auto_advance === 1;
      view.promptTemplate = stage.prompt_template;
    }
    return view;
  });
  const view: ShareView = {
    expiresAt: link.expires_at,
    includeComments,
    includeWorkflow,
    task: {
      title: task.title,
      status: task.status,
      workflowState: task.workflow_state,
      updatedAt: task.updated_at,
      completedAt: task.completed_at,
      closedAt: task.closed_at,
      currentStage: current ? { position: current.position, total: stages.length, name: current.name } : null,
    },
    stages: stageViews,
  };
  if (includeComments) {
    view.comments = comments.map((comment): ShareCommentView => ({
      actorType: comment.actor_type,
      actorName: comment.actor_name,
      body: comment.body,
      createdAt: comment.created_at,
    }));
  }
  return view;
}

export function hashShareToken(token: string): string {
  return hashToken(token);
}
