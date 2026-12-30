import type { FolioActor } from "../../actors.js";
import { newId } from "../../crypto.js";
import { assertStageRunCurrent } from "../../domain/stage-run-guard.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { redactWebhookRunWrite } from "../../domain/webhook-run-write.js";
import { httpError } from "../../errors.js";
import { artifactHref, text } from "../../http/validate.js";
import type { ArtifactRow } from "../../store/collaboration.js";
import type { FolioStore } from "../../store/index.js";
import { requireTaskAccess } from "./task-access.js";

export function addArtifactForActor(
  store: FolioStore,
  actor: FolioActor,
  taskId: string,
  body: Record<string, unknown>,
  options?: { recordActivity?: boolean },
): ArtifactRow {
  return store.transaction(() => {
    const task = requireTaskAccess(store, taskId, actor);
    if (actor.kind === "run") assertStageRunCurrent(store, task.id, actor.stageRunId, actor.tokenId);
    assertTaskNotClosed(task);
    const run = actor.kind === "run"
      ? store.runs.getStageRun(actor.stageRunId)
      : task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
    const rawHref = body.href;
    if (typeof rawHref === "string") {
      const sanitizedHref = redactWebhookRunWrite(store, run, rawHref);
      if (sanitizedHref !== rawHref) throw httpError(400, "bad_field", "connection.webhook_artifact_href");
    }
    const labelInput = typeof body.label === "string" ? redactWebhookRunWrite(store, run, body.label) : body.label;
    const row: ArtifactRow = {
      id: newId("art"),
      task_id: task.id,
      label: text(labelInput, "产物名称", 1, 120),
      href: artifactHref(body.href),
      created_by: actor.name,
      created_at: new Date().toISOString(),
    };
    store.collaboration.insertArtifact(row);
    if (options?.recordActivity) {
      store.collaboration.insertActivity({
        id: newId("act"),
        task_id: task.id,
        actor_type: "agent",
        actor_name: actor.name,
        kind: "artifact",
        body: `提交产物：${row.label}`,
        created_at: row.created_at,
      });
    }
    return row;
  });
}
