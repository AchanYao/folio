import type { ErrorCatalog } from "./types.js";

/** Structured review brief, annotation, decision, and admin acceptance errors. */
export const reviewBriefErrors = {
  "review_brief.not_found": {
    zh: "找不到对应的结构化决策简报。",
    en: "Structured review brief not found.",
  },
  "review_brief.revision_not_found": {
    zh: "找不到指定的简报修订版本。",
    en: "The requested review brief revision was not found.",
  },
  "review_brief.annotation_not_found": {
    zh: "找不到对应的简报批注。",
    en: "Review brief annotation not found.",
  },
  "review_brief.too_large": {
    zh: "简报序列化体积超过 128 KiB 上限，请精简章节内容后重提。",
    en: "The review brief exceeds the 128 KiB serialized size limit. Trim the sections and try again.",
  },
  "review_brief.annotations_too_large": {
    zh: "本次提交的批注与备注总大小超过 32 KiB 上限。",
    en: "The submitted annotations and note exceed the 32 KiB limit.",
  },
  "review_brief.annotations_too_many": {
    zh: "单次操作最多附带 30 条批注。",
    en: "At most 30 annotations can be submitted in one action.",
  },
  "review_brief.pending": {
    zh: "当前阶段存在待人工审阅的决策简报，请先在简报审阅区拍板、打回修订或追问。",
    en: "This stage has a review brief awaiting human decision. Approve, request revision, or ask via the review brief flow instead.",
  },
  "review_brief.revision_required": {
    zh: "当前阶段因简报打回正在修订，须先调用 submit_review_brief 提交新版简报，不能跳过简报直接交付。",
    en: "This stage is revising a rejected review brief. Submit an updated brief with submit_review_brief before delivering.",
  },
  "review_brief.decisions_incomplete": {
    zh: "请先为本版简报的全部待拍板项选择方案，再执行拍板通过。",
    en: "Select an option for every decision in this brief revision before approving.",
  },
  "review_brief.idempotency_conflict": {
    zh: "幂等键已被不同内容的操作使用，请勿复用旧键提交新载荷。",
    en: "This idempotency key was already used with a different request payload.",
  },
  "review_brief.stale_rev": {
    zh: "简报已更新到新版本，请刷新后基于最新版本重新审阅。",
    en: "The review brief has a newer revision. Reload and review the latest revision first.",
  },
  "review_brief.stale_status": {
    zh: "简报状态已发生变化，请刷新页面查看最新状态。",
    en: "The review brief status has changed. Reload to see the latest state.",
  },
  "review_brief.stale_stage": {
    zh: "任务当前阶段已推进或变化，请刷新后再操作。",
    en: "The task has moved to a different stage. Reload and try again.",
  },
  "review_brief.action_not_allowed": {
    zh: "当前简报状态不允许执行此操作。",
    en: "This action is not allowed for the current review brief status.",
  },
  "review_brief.stage_must_be_agent": {
    zh: "只有 Agent 阶段的开放运行可以提交结构化决策简报。",
    en: "Only an open run on an Agent stage can submit a structured review brief.",
  },
  "review_brief.dispatch_stage_continue_only": {
    zh: "任务分发阶段不能声明 approvalEffect 为 complete_stage，请改用 continue_stage 并在拍板后执行分发动作。",
    en: "A task dispatch stage cannot use approvalEffect \"complete_stage\". Use \"continue_stage\" and call dispatch_task after approval.",
  },
  "review_brief.approve_no_annotations": {
    zh: "拍板通过（approve）不能附带批注；如需带批注请改用打回修订（reject）或仅追问（ask）。",
    en: "Approving a brief cannot include annotations. Use reject or ask to submit annotations.",
  },
  "review_brief.ask_no_choices": {
    zh: "仅追问（ask）不能保存拍板选项；如需拍板请使用 approve 或 reject。",
    en: "Asking a follow-up cannot record decision choices. Use approve or reject instead.",
  },
  "review_brief.no_open_run": {
    zh: "当前没有可绑定简报的开放阶段运行。",
    en: "There is no open stage run available to bind a review brief.",
  },
  "review_brief.informational_no_decisions": {
    zh: "deliver_stage 附带的纯信息简报不能包含待拍板 decisions 或 approvalEffect，请改用 submit_review_brief。",
    en: "An informational brief on deliver_stage cannot include decisions or approvalEffect. Use submit_review_brief instead.",
  },
  "review_brief.reject_feedback_required": {
    zh: "带批注打回修订至少需要填写一条批注、总体说明或附带参考选择。",
    en: "Requesting revision requires at least one annotation, an overall note, or a decision choice.",
  },
  "review_brief.ask_feedback_required": {
    zh: "仅追问至少需要填写一条批注或追问说明。",
    en: "Asking a follow-up requires at least one annotation or a note.",
  },
  "review_brief.decide_forbidden": {
    zh: "阶段运行令牌不能执行简报拍板、打回或追问操作。",
    en: "A stage run token cannot approve, request revision, or ask on a review brief.",
  },
  "review_brief.annotation_update_forbidden": {
    zh: "阶段运行令牌不能手动修改简报批注状态。",
    en: "A stage run token cannot manually update review brief annotation status.",
  },
  "review_brief.patch_blocked_by_pending": {
    zh: "当前阶段存在活跃待审简报时，不能改写当前阶段配置。",
    en: "Cannot modify the current stage configuration while a review brief is pending review.",
  },
  "review_brief.bad_approval_effect": {
    zh: "approvalEffect 必须为 complete_stage 或 continue_stage。",
    en: "approvalEffect must be complete_stage or continue_stage.",
  },
  "review_brief.bad_kind": {
    zh: "简报类型无效，须为 decision、plan、review、handoff 或 retro。",
    en: "Invalid review brief kind. Must be decision, plan, review, handoff, or retro.",
  },
  "review_brief.bad_action": {
    zh: "决策动作无效，须为 approve、reject 或 ask。",
    en: "Invalid review brief action. Must be approve, reject, or ask.",
  },
  "review_brief.bad_rev": {
    zh: "简报版本号必须是正整数。",
    en: "Review brief revision number must be a positive integer.",
  },
  "review_brief.bad_filter": {
    zh: "批注筛选条件无效，须为 all、open 或 addressed。",
    en: "Invalid annotation filter. Must be all, open, or addressed.",
  },
  "review_brief.bad_idempotency_key": {
    zh: "幂等键须为 1–120 个非空字符。",
    en: "idempotencyKey must be 1 to 120 non-whitespace characters.",
  },
  "review_brief.bad_section": {
    zh: "简报分节格式无效（需 1–20 节，标题 1–200 字，正文 1–20000 字，且节 ID 唯一）。",
    en: "Invalid review brief sections (1 to 20 sections, unique IDs, heading 1–200 chars, body 1–20000 chars).",
  },
  "review_brief.bad_decision": {
    zh: "待拍板项格式无效（最多 10 项，每项 2–8 个唯一选项，优缺点各最多 8 条）。",
    en: "Invalid review brief decisions (at most 10 decisions, 2 to 8 unique options each, up to 8 pros and 8 cons).",
  },
  "review_brief.bad_choice": {
    zh: "所选方案不存在于当前简报版本中，或存在重复选择。",
    en: "Selected decision or option does not exist in this brief revision, or was duplicated.",
  },
  "review_brief.bad_annotation": {
    zh: "简报批注格式无效：section 锚点须命中当前版本分节，excerpt 锚点须含 1–600 字摘录，批注正文 1–4000 字。",
    en: "Invalid brief annotation: section anchor must match a section in this revision, excerpt anchor requires 1–600 chars quote, body 1–4000 chars.",
  },
  "review_brief.bad_addressed_annotation": {
    zh: "待核销的批注编号不存在、不属于同一简报、不是未闭环状态，或不属于更早版本。",
    en: "An addressedAnnotationId is invalid, belongs to another brief, is not open, or is not from an earlier revision.",
  },
  "review_brief.bad_attachments": {
    zh: "简报附件清单格式无效：最多挂载 20 个附件，每项须为 1–120 字符的非空附件 ID。",
    en: "Invalid review brief attachmentIds: provide an array of at most 20 non-empty attachment IDs (1–120 chars each).",
  },
  "review_brief.attachment_not_found": {
    zh: "所挂载的附件不存在或不属于当前任务。",
    en: "One or more attached files do not exist or do not belong to this task.",
  },
  "review_brief.bad_annotation_status": {
    zh: "批注状态无效，须为 open、addressed 或 dismissed。",
    en: "Invalid annotation status. Must be open, addressed, or dismissed.",
  },
  "review_brief.bad_expected_fields": {
    zh: "请提供合法的 expectedRev、expectedStatus、expectedStageId 与 expectedRunId。",
    en: "Provide valid expectedRev, expectedStatus, expectedStageId, and expectedRunId.",
  },
  "review_brief.bad_note": {
    zh: "总体说明须为不超过 4000 字符的文本。",
    en: "Note must be text of at most 4000 characters.",
  },
  "review_brief.bad_choice_note": {
    zh: "选项备注须为不超过 1000 字符的文本。",
    en: "Decision choice note must be text of at most 1000 characters.",
  },
  "review_brief.reject_target_invalid": {
    zh: "打回目标阶段必须是当前阶段或更早阶段。",
    en: "Send-back target stage must be the current stage or an earlier stage.",
  },
  "review_brief.reject_target_dispatch": {
    zh: "不能打回到更早的任务分发阶段。",
    en: "Cannot send back to an earlier task dispatch stage.",
  },
  "review_brief.admin_accept_run_forbidden": {
    zh: "阶段运行令牌不能执行最终验收。",
    en: "A stage run token cannot accept a task.",
  },
  "review_brief.admin_reject_unstaged_run_forbidden": {
    zh: "阶段运行令牌不能执行无流程任务退回。",
    en: "A stage run token cannot send back an unstaged task.",
  },
} as const satisfies ErrorCatalog;
