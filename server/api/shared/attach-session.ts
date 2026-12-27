import type { AttachMode, AttachSessionInput } from "../../domain/attach-session.js";
import { rejectRetiredResourceFields } from "../../domain/resource-pools/settings.js";
import { httpError } from "../../errors.js";
import { optionalId, optionalNextAction, text } from "../../http/validate.js";
import { startWorktreeFromBody } from "../../project-fields.js";

export function parseAttachSessionBody(
  body: Record<string, unknown>,
  options?: { forCreate?: boolean },
): AttachSessionInput {
  rejectRetiredResourceFields(body);
  if (body.sendPrompt !== undefined && typeof body.sendPrompt !== "boolean") {
    throw httpError(400, "bad_field", "field.must_be_boolean", { label: "sendPrompt" });
  }
  const sendPrompt = body.sendPrompt === true;
  if (sendPrompt) {
    throw httpError(400, "send_prompt_unsupported", "task.send_prompt_unsupported");
  }
  if (options?.forCreate && Object.hasOwn(body, "stageId") && body.stageId !== undefined && body.stageId !== null) {
    throw httpError(400, "bad_field", "session.attach_create_stage_id_forbidden");
  }
  if (options?.forCreate && Object.hasOwn(body, "templateId") && body.templateId !== undefined && body.templateId !== null) {
    throw httpError(400, "bad_field", "session.attach_create_template_id_forbidden");
  }
  const agentId = text(body.agentId, "会话", 1, 200);
  const connectionId = optionalStrictText(body.connectionId, "连接", 80);
  const serverId = optionalStrictText(body.serverId, "宿主机标识", 200);
  const workspaceId = optionalStrictText(body.workspaceId, "工作区", 200);
  const templateId = options?.forCreate ? undefined : optionalTemplateId(body.templateId);
  const stageId = options?.forCreate ? undefined : optionalId(body.stageId, "阶段");
  const templateStageId = optionalId(body.templateStageId, "模板阶段");
  if (stageId && templateStageId) {
    throw httpError(400, "bad_field", "task.stage_and_template_stage");
  }
  const mode = parseAttachMode(body.mode);
  const summary = parseAttachSummary(body.summary, mode);
  const nextAction = body.nextAction === null ? undefined : optionalNextAction(body.nextAction);
  const worktree = options?.forCreate ? undefined : startWorktreeFromBody(body);
  return {
    agentId,
    ...(connectionId ? { connectionId } : {}),
    ...(serverId ? { serverId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(stageId ? { stageId } : {}),
    ...(templateId !== undefined ? { templateId } : {}),
    ...(templateStageId ? { templateStageId } : {}),
    mode,
    ...(summary !== undefined ? { summary } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    sendPrompt,
    ...(worktree ? { worktree } : {}),
  };
}

function optionalStrictText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return text(value, label, 1, max);
}

function optionalTemplateId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return text(value, "模板", 1, 80);
}

function parseAttachMode(value: unknown): AttachMode {
  if (value === undefined || value === null) return "adopt";
  if (value === "adopt" || value === "deliver") return value;
  throw httpError(400, "bad_field", "session.mode_invalid");
}

function parseAttachSummary(value: unknown, mode: AttachMode): string | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = text(value, "交付摘要", 0, 20000);
  if (mode === "adopt" && parsed !== "") {
    throw httpError(400, "bad_field", "session.summary_deliver_only");
  }
  return parsed;
}
