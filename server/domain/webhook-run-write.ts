import { httpError } from "../errors.js";
import { COMMENT_ENTITY_REF_KINDS } from "@shared/vocab.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";

const PROSE: Record<string, true> = { body: true, title: true, name: true, description: true, summary: true,
  acceptanceCriteria: true, reason: true, nextAction: true, rationale: true, promptTemplate: true, rejectLimitPrompt: true,
  bottomLine: true, changeSummary: true, heading: true, prompt: true, context: true, text: true, label: true, note: true, pros: true, cons: true };
const ENUMS: Record<string, readonly string[]> = {
  kind: ["agent", "human_only", "delay", "note", "decision", "plan", "review", "handoff", "retro", "question", "change_request"],
  op: ["update_stage", "insert_stage", "remove_stage", "reorder_stages", "update_policy"],
  action: ["route_project_template", "run_direct", "complete", "split"],
  status: ["open", "addressed", "superseded", "resolved"], priority: ["none", "low", "medium", "high", "urgent"],
  scope: ["task", "stage"], approvalEffect: ["continue_stage", "complete_stage"], timeoutEscalation: ["inbox", "inbox_and_notify"],
};

// Only checked references to persisted Folio entities may contain a coincidental short
// substring. In particular `id` in a brief or insert op and `key` are caller-owned.
const REFERENCES: Record<string, (store: FolioStore, value: string, run: StageRunRow) => unknown> = {
  taskId: (store, id) => store.tasks.getTask(id), targetTaskId: (store, id) => store.tasks.getTask(id),
  projectId: (store, id) => store.tasks.getProject(id), connectionId: (store, id) => store.connections.getConnection(id),
  catalogConnectionId: (store, id) => store.connections.getConnection(id), defaultConnectionId: (store, id) => store.connections.getConnection(id),
  templateId: (store, id) => store.templates.getWorkflowTemplate(id), roleId: (store, id) => store.roles.getRole(id),
  existingTemplateId: (store, id) => store.templates.getWorkflowTemplate(id),
  sharedPromptId: (store, id) => store.promptTemplates.get(id),
  stageRunId: (store, id) => store.runs.getStageRun(id), expectedRunId: (store, id) => store.runs.getStageRun(id),
  stageId: (store, id) => store.workflow.getTaskStage(id), targetStageId: (store, id) => store.workflow.getTaskStage(id),
  expectedStageId: (store, id) => store.workflow.getTaskStage(id), scopeStageId: (store, id) => store.workflow.getTaskStage(id),
  stageIds: (store, id) => store.workflow.getTaskStage(id),
  attachmentIds: (store, id, run) => store.collaboration.getAttachment(id)?.task_id === run.task_id,
  artifactIds: (store, id, run) => store.collaboration.listArtifacts(run.task_id).some((artifact) => artifact.id === id),
  commentId: (store, id) => store.collaboration.getComment(id), parentCommentId: (store, id) => store.collaboration.getComment(id),
  supersedesCommentId: (store, id) => store.collaboration.getComment(id),
};

// These are fixed input-schema keys, not submitted content. Unknown keys can be
// echoed by validation (for example an immutable workflow field), so check those.
const PROTOCOL_KEYS: Record<string, true> = {
  ops: true, fields: true, stage: true, stages: true, templates: true, projects: true, tasks: true,
  sections: true, decisions: true, options: true, annotations: true, imageAnnotations: true, items: true, refs: true, mentions: true, resolves: true,
  id: true, key: true, at: true, idempotencyKey: true, targetItemId: true, sourceStageId: true,
  addressedAnnotationIds: true, expectedRev: true, openItemsOnly: true, statusTo: true,
  modelCandidates: true, provider: true, modeId: true, thinkingOptionId: true, cwd: true, defaultCwd: true,
  defaultModelCandidates: true, defaultProvider: true, defaultModeId: true, defaultThinkingOptionId: true,
  defaultBranch: true, defaultRejectPosition: true, autoAdvance: true, autoStart: true, isolateWorkspace: true,
  worktreeEnabled: true, worktreeBase: true, allowAgentEditTask: true, allowAgentSpawnTasks: true,
  allowAgentEditFutureStages: true, allowAgentSubmitSetupProposal: true, allowAgentDispatch: true,
  reuseStageAgent: true, archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true,
  maxRejects: true, hostWeight: true, resourceClaims: true, resourcePoolId: true, poolId: true, weight: true,
  timeoutSeconds: true, delaySeconds: true, waitUntil: true, waitUntilTime: true, waitTimezone: true,
};

export function protectWebhookCapabilityWrite<T>(store: FolioStore, stageRunId: string | null | undefined, input: T,
  protocolKey?: (container: string, key: string) => boolean | undefined,
): T {
  const run = stageRunId ? store.runs.getStageRun(stageRunId) : null;
  if (run?.driver_type !== "webhook") return input;
  const currentRun = run;
  const secrets = store.webhookRunSecrets(run);
  let long: string[] | undefined;
  function protect(value: unknown, field: string, refKind?: string, trusted = true): unknown {
    const enumeration: readonly string[] | undefined = !trusted ? undefined
      : refKind && field === "kind" ? COMMENT_ENTITY_REF_KINDS : Object.hasOwn(ENUMS, field) ? ENUMS[field] : undefined;
    if (typeof value === "string" && value.trim() && !enumeration?.includes(value)) {
      if (PROSE[field] === true) return redactWriteText(value, secrets);
      if (!secrets) throwMissingCredentials();
      if (redactSensitiveText(value, secrets, "callback") === value) return value;
      const refField = refKind && field === "id" ? (refKind === "stage_run" ? "stageRunId" : refKind === "attachment" ? "attachmentIds" : refKind === "artifact" ? "artifactIds" : field) : field;
      const reference = trusted && Object.hasOwn(REFERENCES, refField) ? REFERENCES[refField] : undefined;
      const id = value.trim();
      if (reference && !secrets.includes(id) && redactSensitiveText(value, long ??= secrets.filter((secret) => secret.length >= 8), "callback") === value
        && reference(store, id, currentRun)) return value;
      throw httpError(400, "bad_field", "connection.webhook_credential_field", { field: "identifier or reference" });
    } else if (Array.isArray(value)) {
      return value.map((entry) => protect(entry, field, refKind, trusted));
    } else if (value && typeof value === "object") {
      const kind = field === "refs" && "kind" in value && typeof value.kind === "string" ? value.kind : undefined;
      return Object.fromEntries(Object.entries(value).map(([key, child]) => {
        const schemaKey = trusted && (protocolKey?.(field, key) ?? (Object.hasOwn(PROTOCOL_KEYS, key) || Object.hasOwn(PROSE, key)
          || Object.hasOwn(ENUMS, key) || Object.hasOwn(REFERENCES, key)));
        if (!schemaKey && redactWriteText(key, secrets) !== key) {
          throw httpError(400, "bad_field", "connection.webhook_credential_field", { field: "property name" });
        }
        return [key, protect(child, key, kind, schemaKey)];
      }));
    }
    return value;
  }
  return protect(input, "") as T;
}

function redactWriteText(value: string, secrets: readonly string[] | null): string {
  if (!secrets) throwMissingCredentials();
  return redactSensitiveText(value, secrets, "callback");
}

function throwMissingCredentials(): never {
  throw httpError(409, "webhook_credentials_missing", "connection.webhook_credentials_missing");
}

export function redactWebhookRunWrite<T>(store: FolioStore, run: StageRunRow | null | undefined, input: T): T {
  if (run?.driver_type !== "webhook") return input;
  const secrets = store.webhookRunSecrets(run);
  function redact(value: unknown): unknown {
    if (typeof value === "string" && value.trim()) return redactWriteText(value, secrets);
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redact(child)]));
    return value;
  }
  return redact(input) as T;
}
