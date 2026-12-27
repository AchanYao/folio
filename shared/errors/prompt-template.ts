import type { ErrorCatalog } from "./types.js";

export const promptTemplateErrors = {
  "prompt_template.not_found": { zh: "找不到此提示词模板。", en: "Prompt template not found." },
  "prompt_template.limit_reached": { zh: "提示词模板已达 200 条上限。", en: "The 200 prompt template limit has been reached." },
  "prompt_template.duplicate_name": { zh: "已存在同名的提示词模板。", en: "A prompt template with this name already exists." },
  "prompt_template.version_conflict": { zh: "模板已被其他人修改。请核对新版后再提交。", en: "This template was edited elsewhere. Review the latest version before saving." },
  "prompt_template.in_use": { zh: "此提示词模板仍被流程模板引用，不能删除。", en: "This prompt template is still referenced by workflow templates and cannot be deleted." },
  "prompt_template.name_control": { zh: "模板名称不能包含控制字符。", en: "The template name cannot contain control characters." },
  "prompt_template.name_invalid": { zh: "模板名称必须为 1 至 80 个字符。", en: "The template name must be 1 to 80 characters." },
  "prompt_template.description_invalid": { zh: "模板简介必须为不超过 500 字符的文本。", en: "The description must be text of at most 500 characters." },
  "prompt_template.content_invalid": { zh: "正文不可为空白，且不能超过 20,000 个字符。", en: "Content must not be blank and must not exceed 20,000 characters." },
  "prompt_template.patch_empty": { zh: "请提供名称、简介或正文。", en: "Provide a name, description or content." },
  "prompt_template.id_required": { zh: "请提供提示词模板 ID。", en: "A prompt template ID is required." },
  "prompt_template.id_mismatch": { zh: "id 与 promptTemplateId 不一致。", en: "id and promptTemplateId do not match." },
  "prompt_template.combined_too_long": { zh: "阶段合并后的有效提示词超过 20,000 个字符。", en: "The combined effective stage prompt exceeds 20,000 characters." },
  "prompt_template.stage_token_forbidden": { zh: "阶段令牌不能新增、变更或解除提示词模板绑定。", en: "Stage tokens cannot add, change or remove prompt template bindings." },
  "prompt_template.snapshot_missing": { zh: "任务阶段缺少共享提示词快照，未派发。", en: "Stage not dispatched: the shared prompt snapshot is missing." },
  "stage_config.shared_prompt_agent_only": { zh: "仅代理阶段可绑定提示词模板。", en: "Only agent stages can bind a prompt template." },
  "stage_config.shared_prompt_id": { zh: "提示词模板 ID 必须为文本或空值。", en: "sharedPromptId must be a string or null." },
  "stage_config.setup_shared_prompt_forbidden": { zh: "立项提案不能设置提示词模板绑定。", en: "Setup proposals cannot bind prompt templates." },
  "template.export_shared_prompt_unsupported": { zh: "暂不支持导出绑定了提示词模板的流程。", en: "Workflows bound to prompt templates cannot be exported yet." },
} as const satisfies ErrorCatalog;
