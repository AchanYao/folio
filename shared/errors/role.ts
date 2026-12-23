import type { ErrorCatalog } from "./types.js";

/** Global role catalog validation, optimistic locking, and reference-protection errors. */
export const roleErrors = {
  "role.not_found": { zh: "找不到这个角色。", en: "Role not found." },
  "role.duplicate_name": { zh: "已存在同名的角色。", en: "A role with this name already exists." },
  "role.limit_reached": { zh: "角色数量已达上限（200 个）。", en: "Role limit reached (200)." },
  "role.version_conflict": {
    zh: "该角色已被其他地方修改，请刷新后核对再保存。",
    en: "This role was changed elsewhere. Refresh and review the latest version before saving.",
  },
  "role.in_use": {
    zh: "该角色仍被流程模板或未结任务引用，请先解除绑定后再删除。",
    en: "This role is still referenced by workflow templates or open tasks. Unbind it before deleting.",
  },
  "role.name_type": { zh: "角色名称必须是文本。", en: "Role name must be a string." },
  "role.name_empty": { zh: "角色名称不能为空。", en: "Role name cannot be empty." },
  "role.name_long": { zh: "角色名称不能超过 80 个字符。", en: "Role name cannot exceed 80 characters." },
  "role.name_control": { zh: "角色名称不能包含换行或控制字符。", en: "Role name cannot contain line breaks or control characters." },
  "role.description_type": { zh: "角色简介必须是文本。", en: "Role description must be a string." },
  "role.description_long": { zh: "角色简介不能超过 500 个字符。", en: "Role description cannot exceed 500 characters." },
  "role.system_prompt_type": { zh: "系统提示词必须是文本。", en: "System prompt must be a string." },
  "role.system_prompt_empty": { zh: "系统提示词不能为空。", en: "System prompt cannot be empty." },
  "role.system_prompt_long": { zh: "系统提示词不能超过 20000 个字符。", en: "System prompt cannot exceed 20000 characters." },
  "role.patch_empty": { zh: "请至少提供名称、简介或系统提示词之一。", en: "Provide at least one of name, description, or systemPrompt." },
  "role.id_required": { zh: "请提供角色 ID（id 或 roleId）。", en: "Role ID (id or roleId) is required." },
  "role.id_mismatch": { zh: "id 与 roleId 不一致。", en: "id and roleId do not match." },
  "role.bad_role_id": { zh: "阶段角色 ID 必须是文本或留空。", en: "Stage roleId must be a string or null." },
} as const satisfies ErrorCatalog;
