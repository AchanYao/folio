import {
  canApproveHumanStagesOf,
  deriveTokenScope,
  isTokenExpired,
  normalizeTokenPermissions,
  parseStoredTokenPermissions,
  type TokenPermission,
} from "@shared/token-permissions.js";
import type { DeskAgentActor, FolioActor } from "./actors.js";
import { hashToken } from "./crypto.js";
import { httpError } from "./errors.js";
import type { TokenRow } from "./store/auth.js";
import type { FolioStore } from "./store/index.js";
import { SHARED_PROMPT_SNAPSHOT_COLUMNS } from "./store/prompt-templates.js";
import { STAGE_CONFIG_COLUMNS, type WorkflowStageInput, type WorkflowStageRow } from "./store/templates.js";
import type { TaskStageRow } from "./store/workflow.js";

export function isClientTokenRowActive(row: TokenRow | null, now = Date.now()): boolean {
  if (!row || row.revoked_at !== null) return false;
  if (isTokenExpired(row.expires_at, now)) return false;
  return parseStoredTokenPermissions(row.permissions_json) !== null;
}

export function buildActiveClientActor(row: TokenRow | null, now = Date.now()): DeskAgentActor {
  if (!row || row.revoked_at !== null || isTokenExpired(row.expires_at, now)) {
    throw httpError(401, "agent_auth", "agent.token_invalid");
  }
  const permissions = parseStoredTokenPermissions(row.permissions_json);
  if (!permissions) {
    throw httpError(401, "agent_auth", "agent.token_invalid");
  }
  return {
    kind: "agent",
    scope: deriveTokenScope(permissions),
    name: row.name,
    tokenId: row.id,
    tokenPrefix: row.token_prefix,
    permissions,
    permissionSet: new Set(permissions),
    canApproveHumanStages: canApproveHumanStagesOf(permissions),
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
  };
}

export function authenticateClientToken(store: FolioStore, raw: string, now = Date.now()): DeskAgentActor {
  const row = store.auth.findTokenByHash(hashToken(raw));
  return buildActiveClientActor(row, now);
}

export function assertClientTokenStillActive(store: FolioStore, tokenId: string, now = Date.now()): DeskAgentActor {
  const row = store.auth.getToken(tokenId);
  return buildActiveClientActor(row, now);
}

export function insufficientPermissionError(missing: readonly TokenPermission[]) {
  const ordered = normalizeTokenPermissions(missing);
  return httpError(403, "insufficient_permission", "agent.insufficient_permission", {
    permissions: ordered.join(", "),
  });
}

export function hasTokenPermission(actor: FolioActor, permission: TokenPermission): boolean {
  if (actor.kind !== "agent") return false;
  return actor.permissionSet.has(permission);
}

export function requireTokenPermissions(actor: FolioActor, ...required: TokenPermission[]): void {
  if (actor.kind !== "agent") return;
  const missing = required.filter((permission) => !actor.permissionSet.has(permission));
  if (missing.length > 0) throw insufficientPermissionError(missing);
}

export function requireAnyTokenPermission(actor: FolioActor, ...anyOf: TokenPermission[]): void {
  if (actor.kind !== "agent") return;
  if (anyOf.some((permission) => actor.permissionSet.has(permission))) return;
  throw insufficientPermissionError(anyOf);
}

export function requirePermissionSet(
  permissions: ReadonlySet<TokenPermission> | undefined,
  ...required: TokenPermission[]
): void {
  if (!permissions) return;
  const missing = required.filter((permission) => !permissions.has(permission));
  if (missing.length > 0) throw insufficientPermissionError(missing);
}

const STAGE_ZERO_DEFAULT_COLS = new Set<string>([
  "isolate_workspace", "auto_advance", "allow_agent_edit_task", "allow_agent_spawn_tasks",
  "allow_agent_edit_future_stages", "allow_agent_submit_setup_proposal", "allow_agent_dispatch",
]);
const STAGE_PERMISSION_COLUMNS = [...STAGE_CONFIG_COLUMNS, ...SHARED_PROMPT_SNAPSHOT_COLUMNS] as const;
type StagePermissionConfig = Partial<Record<(typeof STAGE_PERMISSION_COLUMNS)[number], unknown>>;

export function stageConfigFingerprint(stage: StagePermissionConfig, columns: readonly (keyof StagePermissionConfig)[] = STAGE_CONFIG_COLUMNS): string {
  return JSON.stringify(columns.map((col) => {
    const val = stage[col];
    if (val === undefined) return STAGE_ZERO_DEFAULT_COLS.has(col) ? 0 : null;
    return val;
  }));
}

export type TopologyStage = Pick<TaskStageRow, "id" | "kind" | "auto_advance" | "status"> & {
  allow_agent_dispatch?: number;
  allow_agent_submit_setup_proposal?: number;
  configFingerprint?: string;
};

export function topologyAfterStage(stage: { id: string; status: string; config: Record<string, unknown> }): TopologyStage {
  return {
    id: stage.id,
    kind: stage.config.kind as TaskStageRow["kind"],
    auto_advance: Number(stage.config.auto_advance),
    status: stage.status as TaskStageRow["status"],
    allow_agent_dispatch: Number(stage.config.allow_agent_dispatch ?? 0),
    allow_agent_submit_setup_proposal: Number(stage.config.allow_agent_submit_setup_proposal ?? 0),
    configFingerprint: stageConfigFingerprint(stage.config, STAGE_PERMISSION_COLUMNS),
  };
}

/** G5 (+ B3/B5/I4/R2-B3): workflow topology gate protection for patch_task_workflow, start(stagePatches), and migrate_task_template. */
export function assertWorkflowTopologyPermissions(
  permissions: ReadonlySet<TokenPermission>,
  beforeStages: readonly (TopologyStage & StagePermissionConfig)[],
  afterStages: readonly (TopologyStage & StagePermissionConfig)[],
): void {
  const beforeById = new Map(beforeStages.map((stage) => [stage.id, stage]));
  const afterById = new Map(afterStages.map((stage) => [stage.id, stage]));
  const beforeIndex = new Map(beforeStages.map((stage, index) => [stage.id, index]));
  const afterIndex = new Map(afterStages.map((stage, index) => [stage.id, index]));
  const missing = new Set<TokenPermission>();
  const beforeLast = beforeStages.at(-1) ?? null;
  const afterLast = afterStages.at(-1) ?? null;

  if (!permissions.has("workflow:approve_human")) {
    let violatesHumanGate = false;
    for (const before of beforeStages) {
      const after = afterById.get(before.id);
      if (before.kind === "human_only") {
        if (!after || after.kind !== "human_only") {
          violatesHumanGate = true;
          break;
        }
      }
      if (before.auto_advance === 0) {
        if (after && after.auto_advance === 1) {
          violatesHumanGate = true;
          break;
        }
        if (!after && before.status !== "delivered") {
          violatesHumanGate = true;
          break;
        }
      }
      // B5: prohibit reordering a later stage ahead of an undelivered human_only / auto_advance=0 gate.
      if (before.status !== "delivered" && (before.kind === "human_only" || before.auto_advance === 0)) {
        const gBefore = beforeIndex.get(before.id)!;
        const gAfter = afterIndex.get(before.id);
        if (gAfter !== undefined) {
          for (const candidate of beforeStages) {
            if (beforeIndex.get(candidate.id)! <= gBefore) continue;
            const cAfter = afterIndex.get(candidate.id);
            if (cAfter !== undefined && cAfter < gAfter) {
              violatesHumanGate = true;
              break;
            }
          }
          if (violatesHumanGate) break;
        }
      }
    }
    if (violatesHumanGate) missing.add("workflow:approve_human");
  }

  if (!permissions.has("tasks:accept") && beforeLast && (beforeLast.kind === "human_only" || beforeLast.auto_advance === 0)) {
    const afterPrevLast = afterById.get(beforeLast.id);
    const removedFinalGate = !afterPrevLast;
    const weakenedFinalGate = Boolean(
      afterPrevLast
      && (
        (beforeLast.kind === "human_only" && afterPrevLast.kind !== "human_only")
        || (beforeLast.auto_advance === 0 && afterPrevLast.auto_advance === 1)
      ),
    );
    const bypassedWithAutoFinal = Boolean(
      afterLast
      && afterLast.id !== beforeLast.id
      && afterLast.kind !== "human_only"
      && afterLast.auto_advance === 1,
    );
    if (removedFinalGate || weakenedFinalGate || bypassedWithAutoFinal) {
      missing.add("tasks:accept");
    }
  }

  // B3 + R2-B3: enabling or modifying any allow_agent_dispatch stage requires workflow:approve_human + tasks:accept.
  const touchesDispatch = afterStages.some((after) => {
    if (after.allow_agent_dispatch !== 1) return false;
    const before = beforeById.get(after.id);
    if (!before || before.allow_agent_dispatch !== 1) return true;
    const beforeFp = before.configFingerprint ?? stageConfigFingerprint(before, STAGE_PERMISSION_COLUMNS);
    const afterFp = after.configFingerprint ?? stageConfigFingerprint(after, STAGE_PERMISSION_COLUMNS);
    return beforeFp !== afterFp;
  });
  if (touchesDispatch) {
    if (!permissions.has("workflow:approve_human")) missing.add("workflow:approve_human");
    if (!permissions.has("tasks:accept")) missing.add("tasks:accept");
  }

  // I4 + R2-B3: enabling or modifying any allow_agent_submit_setup_proposal stage requires setup_history:read.
  const touchesSetupProposal = afterStages.some((after) => {
    if (after.allow_agent_submit_setup_proposal !== 1) return false;
    const before = beforeById.get(after.id);
    if (!before || before.allow_agent_submit_setup_proposal !== 1) return true;
    const beforeFp = before.configFingerprint ?? stageConfigFingerprint(before, STAGE_PERMISSION_COLUMNS);
    const afterFp = after.configFingerprint ?? stageConfigFingerprint(after, STAGE_PERMISSION_COLUMNS);
    return beforeFp !== afterFp;
  });
  if (touchesSetupProposal && !permissions.has("setup_history:read")) {
    missing.add("setup_history:read");
  }

  if (missing.size > 0) throw insufficientPermissionError([...missing]);
}

/** B1/B4/G5/G6/R2-I1: permission checks for attaching an external session (pre-check before live Paseo + in-tx TOCTOU check). */
export function assertAttachSessionPermissions(
  store: FolioStore,
  actor: { kind: "human" | "agent" | "system"; stageRunId?: string; tokenPermissions?: ReadonlySet<TokenPermission> },
  taskId: string | null,
  taskStatus: string,
  wasUnstaged: boolean,
  stagesToSkip: readonly Pick<TaskStageRow, "id" | "kind" | "auto_advance">[],
): void {
  if (actor.kind !== "agent" || actor.stageRunId || !actor.tokenPermissions) return;
  const missing = new Set<TokenPermission>();
  if (!actor.tokenPermissions.has("workflow:write")) missing.add("workflow:write");
  if (wasUnstaged && taskStatus === "awaiting_review" && !actor.tokenPermissions.has("tasks:accept")) {
    missing.add("tasks:accept");
  }
  if (stagesToSkip.some((item) => item.kind === "human_only" || item.auto_advance === 0)) {
    if (!actor.tokenPermissions.has("workflow:approve_human")) missing.add("workflow:approve_human");
  }
  if (taskId && stagesToSkip.length > 0 && !actor.tokenPermissions.has("briefs:decide")) {
    const skipIds = new Set(stagesToSkip.map((item) => item.id));
    const hasLiveBrief = store.reviewBriefs.listTaskBriefs(taskId).some(
      (brief) => brief.task_stage_id !== null
        && skipIds.has(brief.task_stage_id)
        && (brief.status === "pending_review" || brief.status === "revision_requested"),
    );
    if (hasLiveBrief) missing.add("briefs:decide");
  }
  if (missing.size > 0) throw insufficientPermissionError([...missing]);
}

/** R2-B3: enforce privileged-stage permissions on newly created custom/direct stages. */
export function assertPrivilegedStagesPermissions(
  permissions: ReadonlySet<TokenPermission> | undefined,
  stages: readonly Pick<WorkflowStageInput, "allow_agent_dispatch" | "allow_agent_submit_setup_proposal">[],
): void {
  if (!permissions) return;
  const missing = new Set<TokenPermission>();
  if (stages.some((item) => item.allow_agent_dispatch === 1)) {
    if (!permissions.has("workflow:approve_human")) missing.add("workflow:approve_human");
    if (!permissions.has("tasks:accept")) missing.add("tasks:accept");
  }
  if (stages.some((item) => item.allow_agent_submit_setup_proposal === 1)) {
    if (!permissions.has("setup_history:read")) missing.add("setup_history:read");
  }
  if (missing.size > 0) throw insufficientPermissionError([...missing]);
}

/** R2-B3: enforce privileged-stage permissions on create/update template after bindPortableStages + parseStages. */
export function assertTemplateStagePermissions(
  permissions: ReadonlySet<TokenPermission> | undefined,
  beforeStages: readonly WorkflowStageRow[],
  afterStages: readonly WorkflowStageInput[] | undefined,
): void {
  if (!permissions || !afterStages) return;
  const beforeById = new Map(beforeStages.map((stage) => [stage.id, stage]));
  const missing = new Set<TokenPermission>();
  for (const after of afterStages) {
    const before = after.id ? beforeById.get(after.id) : undefined;
    const changed = !before || stageConfigFingerprint(before) !== stageConfigFingerprint(after);
    if (after.allow_agent_dispatch === 1 && (!before || before.allow_agent_dispatch !== 1 || changed)) {
      if (!permissions.has("workflow:approve_human")) missing.add("workflow:approve_human");
      if (!permissions.has("tasks:accept")) missing.add("tasks:accept");
    }
    if (after.allow_agent_submit_setup_proposal === 1 && (!before || before.allow_agent_submit_setup_proposal !== 1 || changed)) {
      if (!permissions.has("setup_history:read")) missing.add("setup_history:read");
    }
  }
  if (missing.size > 0) throw insufficientPermissionError([...missing]);
}

/** I4 + R2-B3: pre-check raw request body stages/stagePatches for privileged flags before creating tasks or templates. */
export function assertPrivilegedStageBodyPermissions(
  permissions: ReadonlySet<TokenPermission> | undefined,
  body: Record<string, unknown>,
): void {
  if (!permissions) return;
  const hasFlag = (obj: Record<string, unknown> | null, camel: string, snake: string): boolean =>
    Boolean(obj && (obj[camel] === true || obj[snake] === 1 || obj[snake] === true));
  const checkStages = (list: unknown, camel: string, snake: string): boolean => Array.isArray(list)
    && list.some((item) => item && typeof item === "object" && hasFlag(item as Record<string, unknown>, camel, snake));
  const checkPatches = (list: unknown, camel: string, snake: string): boolean => Array.isArray(list)
    && list.some((item) => {
      if (!item || typeof item !== "object") return false;
      const rec = item as Record<string, unknown>;
      const fields = (rec.fields && typeof rec.fields === "object" ? rec.fields : null) as Record<string, unknown> | null;
      const stage = (rec.stage && typeof rec.stage === "object" ? rec.stage : null) as Record<string, unknown> | null;
      return hasFlag(rec, camel, snake) || hasFlag(fields, camel, snake) || hasFlag(stage, camel, snake);
    });
  const missing = new Set<TokenPermission>();
  if (
    checkStages(body.stages, "allowAgentDispatch", "allow_agent_dispatch")
    || checkPatches(body.stagePatches, "allowAgentDispatch", "allow_agent_dispatch")
  ) {
    if (!permissions.has("workflow:approve_human")) missing.add("workflow:approve_human");
    if (!permissions.has("tasks:accept")) missing.add("tasks:accept");
  }
  if (
    checkStages(body.stages, "allowAgentSubmitSetupProposal", "allow_agent_submit_setup_proposal")
    || checkPatches(body.stagePatches, "allowAgentSubmitSetupProposal", "allow_agent_submit_setup_proposal")
  ) {
    if (!permissions.has("setup_history:read")) missing.add("setup_history:read");
  }
  if (missing.size > 0) throw insufficientPermissionError([...missing]);
}

export function assertAgentDeliverGate(
  actor: { kind: "human" | "agent" | "system"; stageRunId?: string; allowWorkflowAdmin?: boolean; tokenPermissions?: ReadonlySet<TokenPermission> },
  stage: Pick<TaskStageRow, "kind">,
  runStatus: string,
  isFinal: boolean,
): void {
  if (actor.kind !== "agent" || !actor.tokenPermissions) return;
  if (stage.kind === "human_only" || runStatus === "waiting_human") {
    const needed: TokenPermission[] = isFinal ? ["workflow:approve_human", "tasks:accept"] : ["workflow:approve_human"];
    requirePermissionSet(actor.tokenPermissions, ...needed);
    return;
  }
  if (stage.kind === "delay") {
    const needed: TokenPermission[] = isFinal ? ["workflow:write", "tasks:accept"] : ["workflow:write"];
    requirePermissionSet(actor.tokenPermissions, ...needed);
    return;
  }
  requirePermissionSet(actor.tokenPermissions, "workflow:write");
}

export function assertAgentApproveRunGate(
  actor: { kind: "human" | "agent" | "system"; tokenPermissions?: ReadonlySet<TokenPermission> },
  run: { kind: string; status: string },
  isFinal: boolean,
  isCloseBlocked: boolean,
): void {
  if (actor.kind !== "agent") return;
  if (run.kind === "delay" && run.status === "waiting_timer") {
    const needed: TokenPermission[] = isFinal ? ["workflow:write", "tasks:accept"] : ["workflow:write"];
    requirePermissionSet(actor.tokenPermissions, ...needed);
    return;
  }
  if (run.kind === "human_only" || run.status === "waiting_human") {
    const needed: TokenPermission[] = isFinal ? ["workflow:approve_human", "tasks:accept"] : ["workflow:approve_human"];
    requirePermissionSet(actor.tokenPermissions, ...needed);
    return;
  }
  if (isFinal && isCloseBlocked) {
    throw httpError(409, "workflow_blocked", "workflow.close_blocked");
  }
  throw httpError(409, "not_active", "workflow.stage_no_passing_run");
}
