import type { RolePromptDelivery } from "@shared/dto/role.js";
import {
  providerFamily,
  resolveRolePromptDelivery,
  supportsNativeSystemPrompt,
} from "@shared/system-prompt-support.js";
import { rolePromptHash } from "../../roles.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { appendStageInstructions } from "./rules.js";

export type FrozenStageRole = {
  roleId: string;
  roleName: string;
  roleVersion: number;
  rolePrompt: string;
  rolePromptHash: string;
  delivery: RolePromptDelivery;
};

export type StageRoleResolution =
  | { kind: "none" }
  | { kind: "ok"; role: FrozenStageRole }
  | { kind: "missing"; roleId: string; error: string };

export type ReusedRoleSnapshot = {
  roleId: string;
  roleName: string | null;
  roleVersion: number | null;
  rolePromptHash: string | null;
  delivery: RolePromptDelivery | null;
};

/**
 * Resolves the latest role bound to `stage` inside a spawn transaction.
 * Fails closed when a stage still references a deleted role (e.g. a reopened
 * completed task), never silently running without the expected role.
 */
export function resolveStageRoleForSpawn(
  store: FolioStore,
  stage: TaskStageRow,
  provider: string,
): StageRoleResolution {
  const latestStage = store.workflow.getTaskStage(stage.id) ?? stage;
  const roleId = latestStage.role_id ?? null;
  if (!roleId) return { kind: "none" };
  const role = store.roles.getRole(roleId);
  if (!role) {
    return {
      kind: "missing",
      roleId,
      error: `阶段「${latestStage.name}」绑定的全局角色（${roleId}）已删除，已中止派发。请通过流程调整更换或清除角色后再重跑。`,
    };
  }
  const trimmedPrompt = role.system_prompt.trim();
  return {
    kind: "ok",
    role: {
      roleId: role.id,
      roleName: role.name,
      roleVersion: role.version,
      rolePrompt: trimmedPrompt,
      rolePromptHash: rolePromptHash(trimmedPrompt),
      delivery: resolveRolePromptDelivery(provider),
    },
  };
}

export function stageRunRolePatch(role: FrozenStageRole | ReusedRoleSnapshot | null): {
  role_id: string | null;
  role_name: string | null;
  role_version: number | null;
  role_prompt_hash: string | null;
  role_prompt_delivery: RolePromptDelivery | null;
} {
  if (!role) {
    return {
      role_id: null,
      role_name: null,
      role_version: null,
      role_prompt_hash: null,
      role_prompt_delivery: null,
    };
  }
  return {
    role_id: role.roleId,
    role_name: role.roleName,
    role_version: role.roleVersion,
    role_prompt_hash: role.rolePromptHash,
    role_prompt_delivery: role.delivery,
  };
}

export function noteRolePromptFallbackActivity(
  recordActivity: (taskId: string, kind: string, body: string) => void,
  taskId: string,
  role: FrozenStageRole | null,
  provider: string,
): void {
  if (!role || role.delivery !== "prompt_fallback") return;
  const family = providerFamily(provider) || provider;
  recordActivity(
    taskId,
    "role_prompt_fallback",
    `提供方「${family}」不支持 Paseo 原生系统提示词，角色「${role.roleName}」（v${role.roleVersion}）已自动降级附带至首条阶段提示词。`,
  );
}

/**
 * Inserts fallback role instructions after STAGE_FIRST_READ and before Stage instructions,
 * using strictly English framing and leaving native/unbound prompts byte-identical.
 */
export function appendRoleAndStageInstructions(
  lead: string,
  fallbackRolePrompt: string | null | undefined,
  promptTemplate: string,
): string {
  const roleBlock = fallbackRolePrompt?.trim() ?? "";
  if (!roleBlock) return appendStageInstructions(lead, promptTemplate);
  const withRole = `${lead}\n\nRole instructions:\n${roleBlock}`;
  return appendStageInstructions(withRole, promptTemplate);
}

/**
 * 4-quadrant decision for 429 cross-provider continuation when a role is active:
 * only `native -> native` may use in-place provider continue; any fallback side
 * forces respawn so role instructions are neither dropped nor truncated out.
 */
export function canContinueAcrossProviderForRole(run: StageRunRow, targetProvider: string): boolean {
  if (!run.role_id) return true;
  if (run.role_prompt_delivery !== "native") return false;
  return supportsNativeSystemPrompt(targetProvider);
}

/**
 * Checks whether `candidate` can be safely reused for `stage` under `selectedProvider`.
 * Must be called both during static pre-check and inside the final reservation tx.
 */
export function roleReuseMismatch(
  store: FolioStore,
  stage: TaskStageRow,
  candidate: StageRunRow,
  selectedProvider: string,
): string | null {
  const latestStage = store.workflow.getTaskStage(stage.id) ?? stage;
  const stageRoleId = latestStage.role_id ?? null;
  const candidateRoleId = candidate.role_id ?? null;
  if (stageRoleId !== candidateRoleId) return "阶段挂载角色已变更";
  if (stageRoleId === null) return null;
  if (candidate.role_prompt_delivery !== "native" || !supportsNativeSystemPrompt(selectedProvider)) {
    return "角色降级注入不支持同会话复用";
  }
  const latestRole = store.roles.getRole(stageRoleId);
  if (!latestRole) return "阶段挂载角色已删除";
  if (rolePromptHash(latestRole.system_prompt) !== candidate.role_prompt_hash) {
    return "角色系统提示词已变更";
  }
  return null;
}

export function buildReusedRoleSnapshot(
  store: FolioStore,
  stage: TaskStageRow,
  candidate: StageRunRow,
): ReusedRoleSnapshot | null {
  const latestStage = store.workflow.getTaskStage(stage.id) ?? stage;
  const roleId = latestStage.role_id ?? null;
  if (!roleId) return null;
  const latestRole = store.roles.getRole(roleId);
  return {
    roleId,
    roleName: latestRole?.name ?? candidate.role_name ?? null,
    roleVersion: candidate.role_version ?? latestRole?.version ?? null,
    rolePromptHash: candidate.role_prompt_hash ?? null,
    delivery: candidate.role_prompt_delivery ?? null,
  };
}
