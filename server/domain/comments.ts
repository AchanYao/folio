import {
  COMMENT_ITEMS_MAX, COMMENT_SUMMARY_MAX, commentItemRef, commentRef, defaultCommentStatus,
} from "@shared/comment-semantics.js";
import type { CommentItemDto } from "@shared/dto/collaboration.js";
import {
  isCommentItemKind, isCommentItemStatus, isCommentKind, isCommentScope, isCommentStatus,
  type CommentItemKind, type CommentItemStatus, type CommentKind, type CommentScope, type CommentStatus,
} from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { text } from "../http/validate.js";
import type { CommentRow } from "../store/collaboration.js";
import type { FolioStore } from "../store/index.js";

export type CommentActor = {
  /** "agent" is used by both admin tokens and stage run tokens. */
  kind: "human" | "agent";
  name: string;
  stageRunId?: string | null;
  /** Current stage id for stage-run tokens, used as the default stage scope. */
  defaultStageId?: string | null;
};

type ResolveTarget = { commentId: string; itemId?: string };

export function commentItems(row: Pick<CommentRow, "items_json">): CommentItemDto[] {
  if (!row.items_json) return [];
  try {
    const parsed = JSON.parse(row.items_json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const value = item as Record<string, unknown>;
      if (typeof value.id !== "string" || typeof value.text !== "string") return [];
      const kind: CommentItemKind = typeof value.kind === "string" && isCommentItemKind(value.kind) ? value.kind : "note";
      const status: CommentItemStatus = typeof value.status === "string" && isCommentItemStatus(value.status) ? value.status : "open";
      return [{
        id: value.id,
        text: value.text,
        kind,
        status,
        resolvedBy: typeof value.resolvedBy === "string" ? value.resolvedBy : null,
        resolvedAt: typeof value.resolvedAt === "string" ? value.resolvedAt : null,
        resolvedByCommentId: typeof value.resolvedByCommentId === "string" ? value.resolvedByCommentId : null,
      }];
    });
  } catch {
    return [];
  }
}

export function serializeCommentItems(items: CommentItemDto[]): string | null {
  return items.length ? JSON.stringify(items) : null;
}

export function commentHasOpenItems(row: Pick<CommentRow, "items_json">): boolean {
  return commentItems(row).some((item) => item.status === "open");
}

function parseKind(value: unknown, fallback: CommentKind = "note"): CommentKind {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !isCommentKind(value)) throw httpError(400, "bad_field", "comment.kind_invalid");
  return value;
}

function parseScope(value: unknown, fallback: CommentScope = "task"): CommentScope {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !isCommentScope(value)) throw httpError(400, "bad_field", "comment.scope_invalid");
  return value;
}

function parseCommentStatus(value: unknown, fallback: CommentStatus | null): CommentStatus | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== "string" || !isCommentStatus(value)) throw httpError(400, "bad_field", "comment.status_invalid");
  return value;
}

function parseSummary(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "comment.summary_too_long");
  const trimmed = value.trim();
  if (trimmed.length > COMMENT_SUMMARY_MAX) throw httpError(400, "bad_field", "comment.summary_too_long");
  return trimmed.length ? trimmed : null;
}

function parseItemsInput(value: unknown): CommentItemDto[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > COMMENT_ITEMS_MAX) throw httpError(400, "bad_field", "comment.items_invalid");
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw httpError(400, "bad_field", "comment.items_invalid");
    const item = raw as Record<string, unknown>;
    if (typeof item.text !== "string") throw httpError(400, "bad_field", "comment.items_invalid");
    const itemText = item.text.trim();
    if (!itemText || itemText.length > 4000) throw httpError(400, "bad_field", "comment.items_invalid");
    const kind = item.kind === undefined ? "note" : item.kind;
    if (typeof kind !== "string" || !isCommentItemKind(kind)) throw httpError(400, "bad_field", "comment.items_invalid");
    const status = item.status === undefined ? "open" : item.status;
    if (typeof status !== "string" || !isCommentItemStatus(status)) throw httpError(400, "bad_field", "comment.items_invalid");
    return {
      id: String(index + 1),
      text: itemText,
      kind,
      status,
      resolvedBy: null,
      resolvedAt: null,
      resolvedByCommentId: null,
    };
  });
}

function parseScopeStageId(
  store: FolioStore,
  taskId: string,
  scope: CommentScope,
  value: unknown,
  actor: CommentActor,
): string | null {
  if (value !== undefined && value !== null) {
    if (typeof value !== "string" || !value.trim()) throw httpError(400, "bad_field", "comment.scope_stage_not_found");
    const stageId = value.trim();
    if (scope !== "stage") throw httpError(400, "bad_field", "comment.scope_invalid");
    const stage = store.workflow.getTaskStage(stageId);
    if (!stage || stage.task_id !== taskId) throw httpError(400, "bad_field", "comment.scope_stage_not_found");
    return stageId;
  }
  if (scope !== "stage") return null;
  return actor.kind === "agent" && actor.stageRunId && actor.defaultStageId ? actor.defaultStageId : null;
}

function requireComment(store: FolioStore, taskId: string, commentId: string): CommentRow {
  const row = store.collaboration.getComment(commentId);
  if (!row || row.task_id !== taskId) throw httpError(400, "bad_field", "comment.parent_not_found");
  return row;
}

function parseResolveCommentId(store: FolioStore, taskId: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) throw httpError(400, "bad_field", "comment.resolved_by_not_found");
  const id = value.trim();
  const row = store.collaboration.getComment(id);
  if (!row || row.task_id !== taskId) throw httpError(400, "bad_field", "comment.resolved_by_not_found");
  return id;
}

function parseResolves(value: unknown): ResolveTarget[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) throw httpError(400, "bad_field", "comment.resolves_invalid");
  return value.map((raw) => {
    if (typeof raw === "string" && raw.trim()) return { commentId: raw.trim() };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw httpError(400, "bad_field", "comment.resolves_invalid");
    const record = raw as Record<string, unknown>;
    if (typeof record.commentId !== "string" || !record.commentId.trim()) {
      throw httpError(400, "bad_field", "comment.resolves_invalid");
    }
    if (record.itemId !== undefined && (typeof record.itemId !== "string" || !record.itemId.trim())) {
      throw httpError(400, "bad_field", "comment.resolves_invalid");
    }
    return { commentId: record.commentId.trim(), ...(typeof record.itemId === "string" ? { itemId: record.itemId.trim() } : {}) };
  });
}

function addActivity(store: FolioStore, taskId: string, actor: CommentActor, kind: string, body: string, now: string): void {
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind,
    body,
    created_at: now,
  });
}

function resolveTargets(
  store: FolioStore,
  taskId: string,
  targets: ResolveTarget[],
  resolverName: string,
  resolverCommentId: string | null,
  now: string,
  actor: CommentActor,
): void {
  for (const target of targets) {
    const targetRow = store.collaboration.getComment(target.commentId);
    if (!targetRow || targetRow.task_id !== taskId) throw httpError(400, "bad_field", "comment.resolves_invalid");
    const seq = targetRow.seq ?? null;
    if (target.itemId !== undefined) {
      const items = commentItems(targetRow);
      const index = items.findIndex((item) => item.id === target.itemId);
      if (index < 0) throw httpError(400, "bad_field", "comment.item_not_found");
      const current = items[index]!;
      if (current.status === "addressed") continue;
      items[index] = { ...current, status: "addressed", resolvedBy: resolverName, resolvedAt: now, resolvedByCommentId: resolverCommentId };
      store.collaboration.updateCommentSemantics(taskId, targetRow.id, { items_json: serializeCommentItems(items) });
      addActivity(store, taskId, actor, "comment_item_addressed", `将条目 ${commentItemRef(seq, current.id)} 标为已解决。`, now);
      continue;
    }
    if (targetRow.status === "addressed") continue;
    store.collaboration.updateCommentSemantics(taskId, targetRow.id, {
      status: "addressed",
      resolved_by: resolverName,
      resolved_at: now,
      resolved_by_comment_id: resolverCommentId,
    });
    addActivity(store, taskId, actor, "comment_addressed", `将评论 ${commentRef(seq)} 标为已解决。`, now);
  }
}

export function createTaskComment(
  store: FolioStore,
  taskId: string,
  actor: CommentActor,
  input: Record<string, unknown>,
  options: { notifySubmissionId?: string; idempotencyKey?: unknown } = {},
): { row: CommentRow; replay: boolean } {
  return store.transaction(() => {
    const idempotencyKey = options.idempotencyKey === undefined || options.idempotencyKey === null
      ? null
      : parseIdempotencyKey(options.idempotencyKey);
    if (idempotencyKey) {
      const existing = store.collaboration.getCommentByIdempotency(taskId, idempotencyKey);
      if (existing) return { row: existing, replay: true };
    }
    const body = text(input.body, "评论", 1, 20000);
    const kind = parseKind(input.kind);
    const rawStatus = input.status === undefined ? defaultCommentStatus(kind) : parseCommentStatus(input.status, null);
    const scope = parseScope(input.scope);
    const scopeStageId = parseScopeStageId(store, taskId, scope, input.scopeStageId, actor);
    const summary = parseSummary(input.summary);
    const items = parseItemsInput(input.items);
    const parentCommentId = optionalCommentId(input.parentCommentId);
    const targetItemId = optionalCommentId(input.targetItemId);
    if (targetItemId && !parentCommentId) throw httpError(400, "bad_field", "comment.target_requires_parent");
    if (parentCommentId) {
      const parent = requireComment(store, taskId, parentCommentId);
      if (targetItemId && !commentItems(parent).some((item) => item.id === targetItemId)) {
        throw httpError(400, "bad_field", "comment.item_not_found");
      }
    }
    const now = new Date().toISOString();
    const id = newId("cmt");
    const resolves = parseResolves(input.resolves);
    let supersedesCommentId: string | null = null;
    if (input.supersedesCommentId !== undefined && input.supersedesCommentId !== null) {
      if (typeof input.supersedesCommentId !== "string" || !input.supersedesCommentId.trim()) {
        throw httpError(400, "bad_field", "comment.supersede_not_decision");
      }
      const old = store.collaboration.getComment(input.supersedesCommentId.trim());
      if (!old || old.task_id !== taskId) throw httpError(400, "bad_field", "comment.resolves_invalid");
      if ((old.kind ?? "note") !== "decision") throw httpError(400, "bad_field", "comment.supersede_not_decision");
      supersedesCommentId = old.id;
    }
    if (resolves.length) {
      for (const target of resolves) {
        const targetRow = store.collaboration.getComment(target.commentId);
        if (!targetRow || targetRow.task_id !== taskId) throw httpError(400, "bad_field", "comment.resolves_invalid");
        if (target.itemId && !commentItems(targetRow).some((item) => item.id === target.itemId)) {
          throw httpError(400, "bad_field", "comment.item_not_found");
        }
      }
    }
    const resolvedStatus = rawStatus === "addressed";
    const row: CommentRow = {
      id,
      task_id: taskId,
      stage_run_id: actor.kind === "agent" ? actor.stageRunId ?? null : null,
      actor_type: actor.kind,
      actor_name: actor.name,
      body,
      created_at: now,
      notification_json: null,
      mentions_json: null,
      kind,
      status: rawStatus,
      scope,
      scope_stage_id: scopeStageId,
      summary,
      parent_comment_id: parentCommentId,
      target_item_id: targetItemId,
      items_json: serializeCommentItems(items),
      resolved_by: resolvedStatus ? actor.name : null,
      resolved_at: resolvedStatus ? now : null,
      resolved_by_comment_id: null,
      superseded_by_comment_id: null,
      idempotency_key: idempotencyKey,
    };
    store.collaboration.insertComment(row, options.notifySubmissionId);
    const saved = store.collaboration.getComment(id) ?? row;
    if (resolves.length) resolveTargets(store, taskId, resolves, actor.name, id, now, actor);
    if (supersedesCommentId) {
      const old = store.collaboration.getComment(supersedesCommentId)!;
      if (old.status !== "superseded") {
        store.collaboration.updateCommentSemantics(taskId, old.id, { status: "superseded", superseded_by_comment_id: id });
        addActivity(store, taskId, actor, "comment_superseded", `评论 ${commentRef(old.seq)} 已被 ${commentRef(saved.seq ?? null)} 替代。`, now);
      }
    }
    return { row: saved, replay: false };
  });
}

function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "comment.idempotency_invalid");
  const key = value.trim();
  if (!key || key.length > 120) throw httpError(400, "bad_field", "comment.idempotency_invalid");
  return key;
}

function optionalCommentId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) throw httpError(400, "bad_field", "comment.parent_not_found");
  return value.trim();
}

export function updateTaskComment(
  store: FolioStore,
  taskId: string,
  commentId: string,
  actor: CommentActor,
  input: Record<string, unknown>,
  options: { allowBody: boolean; strictFields: boolean },
): CommentRow {
  return store.transaction(() => {
    const existing = store.collaboration.getComment(commentId);
    if (!existing || existing.task_id !== taskId) throw httpError(404, "not_found", "comment.not_found");
    if (options.strictFields) {
      const allowed = new Set(["status", "itemUpdates", "resolvedByCommentId", "supersededByCommentId"]);
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        if (!allowed.has(key)) throw httpError(400, "bad_field", "comment.field_forbidden");
      }
    }
    if (input.body !== undefined && !options.allowBody) throw httpError(400, "bad_field", "comment.field_forbidden");
    const provided = ["body", "summary", "kind", "status", "scope", "scopeStageId", "itemUpdates", "resolvedByCommentId", "supersededByCommentId"]
      .filter((key) => input[key] !== undefined);
    if (provided.length === 0) throw httpError(400, "bad_field", "comment.empty_patch");

    const now = new Date().toISOString();
    const patch: Partial<CommentRow> = {};
    const activities: Array<{ kind: string; body: string }> = [];
    const currentSeq = existing.seq ?? null;

    if (input.body !== undefined) {
      const body = text(input.body, "评论", 1, 20000);
      if (body !== existing.body) {
        patch.body = body;
        // An edited body invalidates mention offsets just like the legacy edit flow.
        patch.mentions_json = null;
        activities.push({ kind: "comment_updated", body: "更新了评论。" });
      }
    }
    if (input.summary !== undefined) patch.summary = parseSummary(input.summary);
    if (input.kind !== undefined) {
      const kind = parseKind(input.kind, existing.kind ?? "note");
      if (kind !== (existing.kind ?? "note")) {
        patch.kind = kind;
        if ((existing.status ?? null) === null && (kind === "question" || kind === "change_request")) {
          patch.status = "open";
        }
      }
    }
    if (input.scope !== undefined || input.scopeStageId !== undefined) {
      const scope = parseScope(input.scope, existing.scope ?? "task");
      const providedStage = input.scopeStageId;
      let scopeStageId: string | null;
      if (providedStage !== undefined) {
        if (providedStage === null || providedStage === "") {
          scopeStageId = scope === "stage" ? parseScopeStageId(store, taskId, scope, null, actor) : null;
        } else {
          scopeStageId = parseScopeStageId(store, taskId, scope, providedStage, actor);
        }
      } else {
        if (scope === "task") scopeStageId = null;
        else if ((existing.scope ?? "task") === "stage") scopeStageId = existing.scope_stage_id ?? parseScopeStageId(store, taskId, scope, null, actor);
        else scopeStageId = parseScopeStageId(store, taskId, scope, null, actor);
      }
      if (scope !== (existing.scope ?? "task") || scopeStageId !== (existing.scope_stage_id ?? null)) {
        patch.scope = scope;
        patch.scope_stage_id = scopeStageId;
        activities.push({ kind: "comment_updated", body: "更新了评论作用域。" });
      }
    }

    const requestedResolverId = input.resolvedByCommentId === undefined
      ? undefined : parseResolveCommentId(store, taskId, input.resolvedByCommentId);
    const requestedSupersederId = input.supersededByCommentId === undefined
      ? undefined : parseResolveCommentId(store, taskId, input.supersededByCommentId);

    if (input.status !== undefined || input.supersededByCommentId !== undefined) {
      const requested = input.status !== undefined
        ? parseCommentStatus(input.status, existing.status ?? null)
        : "superseded";
      if (requested !== "addressed" && requested !== "superseded" && requested !== "open" && requested !== null) {
        throw httpError(400, "bad_field", "comment.status_invalid");
      }
      const previous = existing.status ?? null;
      if (requested === "addressed") {
        patch.status = "addressed";
        patch.resolved_by = actor.name;
        patch.resolved_at = now;
        patch.resolved_by_comment_id = requestedResolverId ?? existing.resolved_by_comment_id ?? null;
        if (previous !== "addressed") activities.push({ kind: "comment_addressed", body: `将评论 ${commentRef(currentSeq)} 标为已解决。` });
      } else if (requested === "superseded") {
        patch.status = "superseded";
        patch.superseded_by_comment_id = requestedSupersederId ?? existing.superseded_by_comment_id ?? null;
        if (previous !== "superseded") activities.push({ kind: "comment_superseded", body: `将评论 ${commentRef(currentSeq)} 标为已替代。` });
      } else {
        patch.status = requested;
        patch.resolved_by = null;
        patch.resolved_at = null;
        patch.resolved_by_comment_id = null;
        patch.superseded_by_comment_id = null;
        if (previous !== requested) activities.push({ kind: "comment_reopened", body: `将评论 ${commentRef(currentSeq)} 标为待处理。` });
      }
    }

    if (requestedResolverId !== undefined && (patch.status ?? existing.status) !== "addressed") {
      // Allow recording the resolving comment when the comment is already addressed.
      if ((existing.status ?? null) === "addressed") {
        patch.resolved_by_comment_id = requestedResolverId;
      }
    }
    if (requestedSupersederId !== undefined && (patch.status ?? existing.status) !== "superseded") {
      if ((existing.status ?? null) === "superseded") patch.superseded_by_comment_id = requestedSupersederId;
    }

    if (input.itemUpdates !== undefined) {
      if (!Array.isArray(input.itemUpdates) || input.itemUpdates.length > COMMENT_ITEMS_MAX) {
        throw httpError(400, "bad_field", "comment.item_updates_invalid");
      }
      const items = commentItems(existing);
      for (const raw of input.itemUpdates) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw httpError(400, "bad_field", "comment.item_updates_invalid");
        const update = raw as Record<string, unknown>;
        if (typeof update.itemId !== "string" || !update.itemId.trim()) throw httpError(400, "bad_field", "comment.item_updates_invalid");
        if (typeof update.status !== "string" || !isCommentItemStatus(update.status)) {
          throw httpError(400, "bad_field", "comment.item_updates_invalid");
        }
        const index = items.findIndex((item) => item.id === update.itemId);
        if (index < 0) throw httpError(400, "bad_field", "comment.item_not_found");
        const current = items[index]!;
        const nextStatus = update.status as CommentItemStatus;
        if (current.status === nextStatus) continue;
        if (nextStatus === "addressed") {
          items[index] = {
            ...current,
            status: "addressed",
            resolvedBy: actor.name,
            resolvedAt: now,
            resolvedByCommentId: requestedResolverId ?? null,
          };
          activities.push({ kind: "comment_item_addressed", body: `将条目 ${commentItemRef(currentSeq, current.id)} 标为已解决。` });
        } else {
          items[index] = { ...current, status: "open", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null };
          activities.push({ kind: "comment_item_reopened", body: `将条目 ${commentItemRef(currentSeq, current.id)} 标为待处理。` });
        }
      }
      patch.items_json = serializeCommentItems(items);
    }

    const changed = Object.keys(patch).length > 0;
    if (!changed && activities.length === 0 && provided.length > 0) {
      // Idempotent no-op patch: return the unchanged row without writing an activity entry.
      return existing;
    }
    const saved = store.collaboration.updateCommentSemantics(taskId, commentId, patch);
    if (!saved) throw httpError(404, "not_found", "comment.not_found");
    for (const activity of activities) addActivity(store, taskId, actor, activity.kind, activity.body, now);
    return saved;
  });
}

