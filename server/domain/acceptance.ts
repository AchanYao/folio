import { parseAcceptanceChecklist } from "@shared/acceptance-checklist.js";
import { COVERAGE_STATUSES, EVIDENCE_KINDS, EVIDENCE_STATUSES } from "@shared/vocab.js";
import type { AcceptanceChecklistItemDto, EvidenceCriteriaRefDto, EvidencePackDto, TaskEvidenceDto } from "@shared/dto/collaboration.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { assertTaskNotClosed } from "./task-closure.js";
import type { StageRunRow } from "../store/stage-runs.js";
import { redactWebhookRunWrite } from "./webhook-run-write.js";

type SubmittedCriteriaRef = Omit<EvidenceCriteriaRefDto, "currentItemKey">;
type Payload = Pick<TaskEvidenceDto, "title" | "summary" | "command" | "commitSha" | "filesChanged" | "artifactIds" | "attachmentIds"> & {
  criteriaRefs: SubmittedCriteriaRef[];
};
type EvidenceRow = {
  id: string; task_id: string; task_stage_id: string | null; stage_run_id: string | null;
  stage_name: string | null; run_attempt: number | null; payload_json: string;
  kind: TaskEvidenceDto["kind"]; status: TaskEvidenceDto["status"];
  actor_type: TaskEvidenceDto["actorType"]; actor_name: string; created_at: string;
};

function cycleSince(store: FolioStore, taskId: string): string | null {
  return store.collaboration.latestEvidenceCycleStart(taskId);
}

export function evidenceSummary(store: FolioStore, taskId: string) {
  return store.collaboration.getEvidenceSummary(taskId, cycleSince(store, taskId));
}

function present(row: EvidenceRow, since: string | null, links: Record<number, string> | string[]): TaskEvidenceDto {
  const payload = JSON.parse(row.payload_json) as Payload;
  const currentCycle = since === null || row.created_at >= since;
  return {
    ...payload,
    criteriaRefs: payload.criteriaRefs.map((ref, i) => ({ ...ref, currentItemKey: currentCycle ? links[i] ?? null : null })),
    id: row.id, taskId: row.task_id, taskStageId: row.task_stage_id, stageName: row.stage_name,
    stageRunId: row.stage_run_id, runAttempt: row.run_attempt, kind: row.kind, status: row.status,
    actorType: row.actor_type, actorName: row.actor_name, createdAt: row.created_at, currentCycle,
  };
}

export function listEvidence(store: FolioStore, taskId: string, since = cycleSince(store, taskId)): TaskEvidenceDto[] {
  // Rows predating the projection have no verifiable cross-edit association. Read their original refs only.
  const rows = store.collaboration.listEvidenceRows(taskId) as (EvidenceRow & { criteria_links_json: string })[];
  return rows.map((row) => present(row, since, JSON.parse(row.criteria_links_json) as Record<number, string>));
}

export function buildChecklist(store: FolioStore, task: TaskRow, evidences = listEvidence(store, task.id)): AcceptanceChecklistItemDto[] {
  const rows = store.collaboration.listAcceptanceChecks(task.id);
  const checks = new Map(rows.map((row) => [row.item_key, row]));
  const coverage = new Map<string, EvidenceCriteriaRefDto["status"]>();
  for (const evidence of evidences) {
    if (!evidence.currentCycle) continue;
    for (const ref of evidence.criteriaRefs) {
      if (ref.currentItemKey !== null && !coverage.has(ref.currentItemKey)) coverage.set(ref.currentItemKey, ref.status);
    }
  }
  return parseAcceptanceChecklist(task.acceptance_criteria).map((item) => {
    const check = checks.get(item.itemKey);
    return { ...item, checked: !!check, checkedBy: check?.checked_by ?? null, checkedAt: check?.checked_at ?? null, latestEvidenceStatus: coverage.get(item.itemKey) ?? null };
  });
}

export function buildEvidencePack(store: FolioStore, taskId: string, counts: Pick<EvidencePackDto["counts"], "deliveries" | "artifacts" | "attachments">): EvidencePackDto {
  const currentCycleSince = cycleSince(store, taskId);
  const evidences = listEvidence(store, taskId, currentCycleSince);
  const current = evidences.filter((item) => item.currentCycle);
  const tracksEngineeringCategories = evidences.some((item) => item.kind !== "note");
  return {
    currentCycleSince, evidences,
    missingCategories: tracksEngineeringCategories
      ? (["diff", "check", "review"] as const).filter((kind) => !current.some((item) => item.kind === kind))
      : [],
    hasFailedCheck: current.some((item) => item.status === "fail"),
    counts: { ...counts, currentEvidences: current.length, historicalEvidences: evidences.length - current.length },
  };
}

export function setAcceptanceCheck(store: FolioStore, taskId: string, itemKey: string, input: { checked?: unknown; expectedRevision?: unknown }, actorName: string) {
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    assertTaskNotClosed(task);
    const { checked, expectedRevision } = input;
    if (typeof checked !== "boolean") throw httpError(400, "bad_field", "task_event.acceptance_check_boolean");
    if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw httpError(400, "bad_field", "task_event.acceptance_revision_missing");
    }
    if (expectedRevision !== task.acceptance_checklist_revision) {
      throw httpError(409, "stale_acceptance_checklist", "task_event.acceptance_revision_stale");
    }
    if (!parseAcceptanceChecklist(task.acceptance_criteria).some((item) => item.itemKey === itemKey)) {
      throw httpError(404, "not_found", "task_event.acceptance_item_missing");
    }
    if (checked) {
      store.collaboration.upsertAcceptanceCheck(task.id, itemKey, actorName, new Date().toISOString());
    } else {
      store.collaboration.deleteAcceptanceCheck(task.id, itemKey);
    }
    return buildChecklist(store, task);
  });
}

function bad(field: string): never {
  throw httpError(400, "bad_field", "task_event.evidence_field_invalid", { field });
}

function validText(value: unknown, field: string, max: number, min = 0, measureTrimmed = false): string {
  if (typeof value !== "string") bad(field);
  const clean = value.trim();
  if (clean.length < min || (measureTrimmed ? clean.length : value.length) > max) bad(field);
  return clean;
}

function enumValue<const T extends readonly string[]>(value: unknown, field: string, choices: T): T[number] {
  if (typeof value !== "string" || !choices.includes(value)) bad(field);
  return value;
}

function array(value: unknown, field: string, max: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) bad(field);
  return value;
}

function redactEvidenceInput(
  store: FolioStore,
  run: StageRunRow | null,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (run?.driver_type !== "webhook") return body;
  const selected: Record<string, unknown> = {};
  for (const key of ["title", "summary", "command", "commitSha"]) {
    if (typeof body[key] === "string") selected[key] = body[key];
  }
  if (Array.isArray(body.filesChanged)) {
    selected.filesChanged = body.filesChanged.map((item) => typeof item === "string" ? item : undefined);
  }
  if (Array.isArray(body.criteriaRefs)) {
    selected.criteriaRefs = body.criteriaRefs.map((raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const ref = raw as Record<string, unknown>;
      return typeof ref.note === "string" ? { note: ref.note } : {};
    });
  }
  if (Object.keys(selected).length === 0) return body;
  const redacted = redactWebhookRunWrite(store, run, selected);
  const next: Record<string, unknown> = { ...body };
  for (const key of ["title", "summary", "command", "commitSha"]) {
    if (typeof body[key] === "string" && typeof redacted[key] === "string") next[key] = redacted[key];
  }
  const bodyFiles = body.filesChanged;
  const redactedFiles = redacted.filesChanged;
  if (Array.isArray(bodyFiles) && Array.isArray(redactedFiles)) {
    next.filesChanged = bodyFiles.map((item, index) => (
      typeof item === "string" && typeof redactedFiles[index] === "string" ? redactedFiles[index] : item
    ));
  }
  const bodyRefs = body.criteriaRefs;
  const redactedRefs = redacted.criteriaRefs;
  if (Array.isArray(bodyRefs) && Array.isArray(redactedRefs)) {
    next.criteriaRefs = bodyRefs.map((raw, index) => {
      const red = redactedRefs[index];
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || !red || typeof red !== "object" || Array.isArray(red)) return raw;
      const ref = raw as Record<string, unknown>;
      const redactedRef = red as Record<string, unknown>;
      return typeof ref.note === "string" && typeof redactedRef.note === "string"
        ? { ...ref, note: redactedRef.note }
        : raw;
    });
  }
  return next;
}

export function insertEvidence(store: FolioStore, task: TaskRow, actorName: string, stageRunId: string | null, rawBody: Record<string, unknown>, knownSecrets: readonly string[]): TaskEvidenceDto {
  const run = stageRunId ? store.runs.getStageRun(stageRunId) : null;
  if (stageRunId && (!run || run.task_id !== task.id)) bad("stageRunId");
  const body = redactEvidenceInput(store, run, rawBody);
  const safeSecrets = run?.driver_type === "webhook" ? [] : knownSecrets;
  const safe = (value: string, max: number) => redactSensitiveText(value, safeSecrets).slice(0, max);
  const safeActorName = run?.driver_type === "webhook" ? redactWebhookRunWrite(store, run, actorName) : safe(actorName, 160);
  const kind = enumValue(body.kind, "kind", EVIDENCE_KINDS);
  const status = enumValue(body.status === undefined ? "info" : body.status, "status", EVIDENCE_STATUSES);
  const criteria = parseAcceptanceChecklist(task.acceptance_criteria);
  const criteriaRefs = array(body.criteriaRefs, "criteriaRefs", 30).map((value): SubmittedCriteriaRef => {
    if (!value || typeof value !== "object" || Array.isArray(value)) bad("criteriaRefs");
    const ref = value as Record<string, unknown>;
    const item = criteria.find(({ itemKey, index }) => (ref.itemKey !== undefined || ref.index !== undefined)
      && (ref.itemKey === undefined || itemKey === ref.itemKey) && (ref.index === undefined || index === ref.index));
    if (!item) bad("criteriaRefs");
    return { itemKey: item.itemKey, index: item.index, status: enumValue(ref.status, "criteriaRefs.status", COVERAGE_STATUSES),
      note: ref.note === undefined ? "" : safe(validText(ref.note, "criteriaRefs.note", 400), 400) };
  });
  const artifactIds = array(body.artifactIds, "artifactIds", 20).map((id) => validText(id, "artifactIds", 80, 1));
  const attachmentIds = array(body.attachmentIds, "attachmentIds", 20).map((id) => validText(id, "attachmentIds", 80, 1));
  if (artifactIds.length) {
    const owned = new Set(store.collaboration.listArtifacts(task.id).map(({ id }) => id));
    if (artifactIds.some((id) => !owned.has(id))) bad("artifactIds");
  }
  if (attachmentIds.some((id) => store.collaboration.getAttachment(id)?.task_id !== task.id)) bad("attachmentIds");
  const commitSha = body.commitSha === undefined ? null : validText(body.commitSha, "commitSha", 80);
  // eslint-disable-next-line no-control-regex -- refs must not contain control characters, even at their edges.
  if (typeof body.commitSha === "string" && /[\x00-\x1f\x7f]/u.test(body.commitSha)) bad("commitSha");
  const payload: Payload = {
    title: safe(validText(body.title, "title", 160, 1, true), 160),
    summary: body.summary === undefined ? "" : safe(validText(body.summary, "summary", 4000), 4000),
    command: body.command === undefined ? null : safe(validText(body.command, "command", 500), 500),
    commitSha: commitSha === null ? null : safe(commitSha, 80),
    filesChanged: array(body.filesChanged, "filesChanged", 50).map((file) => safe(validText(file, "filesChanged", 300, 1), 300)),
    criteriaRefs, artifactIds, attachmentIds,
  };
  const row: EvidenceRow = {
    id: newId("evd"), task_id: task.id, task_stage_id: run?.task_stage_id ?? null, stage_run_id: stageRunId,
    stage_name: run ? store.workflow.getTaskStage(run.task_stage_id)?.name ?? null : null, run_attempt: run?.attempt ?? null,
    actor_type: "agent", actor_name: safeActorName.slice(0, 160), kind, status, payload_json: JSON.stringify(payload), created_at: new Date().toISOString(),
  };
  const links = criteriaRefs.map((ref) => ref.itemKey);
  store.collaboration.insertEvidenceRow(row, links);
  store.collaboration.insertActivity({ id: newId("act"), task_id: task.id, actor_type: row.actor_type, actor_name: row.actor_name,
    kind: "evidence_added", body: payload.title, created_at: row.created_at });
  return present(row, cycleSince(store, task.id), links);
}
