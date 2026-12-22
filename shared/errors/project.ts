import type { ErrorCatalog } from "./types.js";

/** Projects and the workflow templates attached to them. */
export const projectErrors = {
  "project.max_concurrency": { zh: "最大并行数必须是 0 到 100 的整数。", en: "Max concurrency must be an integer from 0 to 100." },
  "project.version_conflict": { zh: "该项目配置已被其他地方修改，请刷新后复核再保存。", en: "This project configuration was changed elsewhere. Refresh and review the latest version before saving." },
  "project.concurrency_conflict": { zh: "该项目的并发上限已被其他地方修改，请刷新后重试。", en: "This project's concurrency limit was changed elsewhere. Refresh and try again." },
  "project.auto_start_boolean": { zh: "自动启动需要是布尔值。", en: "Auto-start must be true or false." },
  "project.custom_workflow_start_only": { zh: "自定义流程只能在启动时传入。", en: "Custom workflow fields can only be sent when starting." },
  "project.import_flag_boolean": { zh: "导入标记需要是布尔值。", en: "The import flag must be true or false." },
  "project.import_connection_required": { zh: "导入需要选择宿主机。", en: "Choose a host to import." },
  "project.root_taken": { zh: "这台宿主机上已有使用该根目录的项目，没有新增或覆盖。", en: "This host already has a project with that root directory. Nothing was added or overwritten." },
  "project.model_candidates_list": { zh: "默认模型候选需要是列表。", en: "Default model candidates must be a list." },
  "project.model_candidates_too_many": { zh: "默认模型候选最多 16 项。", en: "At most 16 default model candidates are allowed." },
  "project.model_candidate_invalid": { zh: "默认模型候选格式不对。", en: "A default model candidate is malformed." },
  "project.model_candidate_provider": { zh: "默认模型候选需要合法的 provider/model。", en: "A default model candidate needs a valid provider/model." },
  "project.model_candidate_duplicate": { zh: "默认模型候选不能重复。", en: "Default model candidates must not repeat." },
  "project.prompt_template_text": { zh: "默认执行指令需要是文本。", en: "The default execution prompt must be text." },
  "project.prompt_template_long": { zh: "默认执行指令不能超过 20000 字符。", en: "The default execution prompt must be at most 20000 characters." },
  "template.row_missing": { zh: "模板没有写上。", en: "No template was provided." },
  "template.preset_missing": { zh: "预设模板没有写上。", en: "Preset template was not provided." },
  "template.none_available": {
    zh: "没有可用流程模板，请先选择模板。",
    en: "No workflow template is configured. Choose a template first.",
    hint: {
      zh: "目标项目未配置默认模板。可在 start_workflow 传 templateId 或自定义 stages，或为项目配置默认宿主机与工作目录后直接单阶段执行（未配默认模型时自动选模），或先为项目配置默认模板。",
      en: "The target project has no default template. Pass templateId or custom stages to start_workflow, or configure the project's default host and working directory for a single-stage direct run (models are chosen automatically when none are configured), or configure a default template for the project first.",
    },
  },
  "template.stage_token_forbidden": { zh: "阶段令牌不能导入或导出流程模板。", en: "Stage tokens cannot import or export workflow templates." },
  "template.content_too_large": { zh: "模板内容不能超过 1 MiB。", en: "Template content cannot exceed 1 MiB." },
  "template.draft_too_large": { zh: "模板草稿 JSON 不能超过 2 MiB。", en: "The template draft JSON cannot exceed 2 MiB." },
  "template.export_yaml_too_large": { zh: "导出 YAML 超过 1 MiB。请缩短模板内容后重试。", en: "The exported YAML exceeds 1 MiB. Shorten the template and try again." },
  "template.export_json_too_large": { zh: "导出 JSON 超过 1 MiB。请缩短模板内容后重试。", en: "The exported JSON exceeds 1 MiB. Shorten the template and try again." },
  "template.catalog_connection_required": { zh: "含 Agent 阶段的模板必须选择加载模型列表的宿主机。", en: "A template with agent stages must select a host that loads the model list." },
} as const satisfies ErrorCatalog;
