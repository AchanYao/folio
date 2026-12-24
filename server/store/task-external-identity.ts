import type Database from "better-sqlite3";
import type { TaskStatus } from "@shared/vocab.js";
import { httpError } from "../errors.js";
import { TASK_ROW_SELECT } from "./task-types.js";

export type ExternalIdentityTaskState = {
  id: string;
  project_id: string;
  status: TaskStatus;
  external_ref: string | null;
  external_namespace: string | null;
  external_namespace_archived?: string | null;
};

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "done" || status === "closed";
}

export function queryActiveTaskByExternalIdentity<T>(
  db: Database.Database,
  projectId: string,
  namespace: string,
  externalRef: string,
): T | null {
  return (db.prepare(
    `${TASK_ROW_SELECT} WHERE t.project_id = ? AND t.external_namespace = ? AND t.external_ref = ? AND t.status NOT IN ('done', 'closed') ORDER BY t.updated_at DESC, t.id DESC LIMIT 1`,
  ).get(projectId, namespace, externalRef) as T | undefined) ?? null;
}

export function queryActiveDispatchedTasksByExternalIdentity<T>(
  db: Database.Database,
  namespace: string,
  externalRef: string,
): T[] {
  return db.prepare(
    `${TASK_ROW_SELECT}
     WHERE t.external_namespace = ? AND t.external_ref = ?
       AND t.status NOT IN ('done', 'closed')
       AND EXISTS (
         SELECT 1 FROM task_stages ts
         WHERE ts.task_id = t.id AND ts.allow_agent_dispatch = 1
       )
     ORDER BY t.updated_at DESC, t.id DESC`,
  ).all(namespace, externalRef) as T[];
}

export function needsExternalIdentityTransaction(
  current: ExternalIdentityTaskState,
  patch: Partial<Pick<ExternalIdentityTaskState, "status" | "project_id" | "external_namespace" | "external_namespace_archived">>,
): boolean {
  return (
    current.external_ref !== null
    && (current.external_namespace !== null || (current.external_namespace_archived ?? null) !== null)
    && (
      patch.status !== undefined
      || patch.project_id !== undefined
      || patch.external_namespace !== undefined
      || patch.external_namespace_archived !== undefined
    )
  );
}

export function reconcileExternalIdentityOnUpdate(
  current: ExternalIdentityTaskState,
  next: ExternalIdentityTaskState,
  findActive: (projectId: string, namespace: string, externalRef: string) => { id: string } | null,
): { detachedHolderId: string | null } {
  if (isTerminalTaskStatus(next.status)) {
    if (next.external_namespace != null) {
      next.external_namespace_archived = next.external_namespace;
      next.external_namespace = null;
    }
    return { detachedHolderId: null };
  }
  const archived = next.external_namespace_archived ?? null;
  if (next.project_id !== current.project_id) {
    const effectiveNamespace = next.external_namespace ?? archived;
    if (effectiveNamespace !== null && next.external_ref !== null) {
      const holder = findActive(next.project_id, effectiveNamespace, next.external_ref);
      if (holder && holder.id !== current.id) {
        throw httpError(409, "external_identity_conflict", "workflow.external_identity_conflict");
      }
      if (current.status === "done" && next.external_namespace === null && archived !== null) {
        next.external_namespace = archived;
        next.external_namespace_archived = null;
      }
    }
    return { detachedHolderId: null };
  }
  if (
    current.status === "done"
    && next.external_namespace === null
    && archived !== null
    && next.external_ref !== null
  ) {
    const holder = findActive(next.project_id, archived, next.external_ref);
    if (!holder || holder.id === current.id) {
      next.external_namespace = archived;
      next.external_namespace_archived = null;
      return { detachedHolderId: null };
    }
    return { detachedHolderId: holder.id };
  }
  return { detachedHolderId: null };
}
