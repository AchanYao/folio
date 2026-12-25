export type EventRunOutcome = "created_task" | "appended_comment" | "ignored" | "deduplicated" | "error" | "acknowledged";

export type EventRunSummary = {
  outcome: EventRunOutcome;
  matchedRuleIndex: number | null;
  matchedRuleAction: "create_or_update" | "comment_only" | "ignore" | null;
  created: { taskId?: string; commentId?: string; artifactId?: string };
  updated: { taskId?: string; startStatus?: string | null; templateId?: string | null };
  notifications: string[];
  summaryText: string;
};

export type EventDryRun = {
  dryRun: true;
  deduplicated: boolean;
  matchedRuleIndex: number | null;
  matchedRuleAction: EventRunSummary["matchedRuleAction"];
  outcome: EventRunOutcome;
  projectId: string | null;
  templateId: string | null;
  targetTaskId: string | null;
  autoStart: "start" | "skip_no_template" | "not_requested";
  summaryText: string;
  summaryTextByLanguage?: { "zh-CN": string; en: string };
  error: string | null;
  errorByLanguage?: { "zh-CN": string; en: string };
};

export function buildEventRunSummary(input: {
  outcome: EventRunOutcome;
  matchedRuleIndex: number | null;
  matchedRuleAction: EventRunSummary["matchedRuleAction"];
  taskId?: string | null;
  commentId?: string | null;
  artifactId?: string | null;
  startStatus?: string | null;
  templateId?: string | null;
  error?: string | null;
  reason?: string | null;
}): EventRunSummary {
  const outcome = input.outcome;
  const rule = input.matchedRuleIndex == null
    ? input.matchedRuleAction ? `未命中路由规则，使用默认策略（${input.matchedRuleAction}）` : "未命中路由规则"
    : `命中规则 ${input.matchedRuleIndex + 1}（${input.matchedRuleAction ?? "默认"}）`;
  let summaryText: string;
  if (outcome === "acknowledged") summaryText = "Webhook 握手校验通过，未创建任务。";
  else if (outcome === "deduplicated") summaryText = `投递号重复，未再次创建任务或评论。${rule}。`;
  else if (outcome === "ignored") summaryText = input.reason ? `已忽略（${input.reason}），未创建任务。` : `已忽略，未创建任务。${rule}。`;
  else if (outcome === "error") summaryText = `未写入成功结果：${input.error ?? "失败"}。${rule}。`;
  else if (outcome === "appended_comment") summaryText = `已向任务 ${input.taskId ?? ""} 追加评论。${rule}。`;
  else {
    const start = input.startStatus === "skipped_no_template"
      ? "没有可用模板，未启动流程"
      : input.startStatus === "failed"
        ? `流程启动失败${input.error ? `：${input.error}` : ""}`
        : input.startStatus === "not_requested" || input.startStatus == null
          ? "未请求启动流程"
          : input.startStatus === "started" || input.startStatus === "launching" || input.startStatus === "queued" || input.startStatus === "pending"
            ? `流程启动结果：${input.startStatus}`
            : "未请求启动流程";
    summaryText = `已新建任务 ${input.taskId ?? ""}，${start}。${rule}。`;
  }
  const notifications = ["external_event.processed"];
  if (outcome === "appended_comment") notifications.push("comment.created");
  if (input.startStatus === "pending" || input.startStatus === "started" || input.startStatus === "launching" || input.startStatus === "queued") notifications.push("workflow.start");
  return {
    outcome,
    matchedRuleIndex: input.matchedRuleIndex,
    matchedRuleAction: input.matchedRuleAction,
    created: {
      ...(input.taskId && outcome === "created_task" ? { taskId: input.taskId } : {}),
      ...(input.commentId ? { commentId: input.commentId } : {}),
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
    },
    updated: {
      ...(input.taskId && outcome !== "created_task" ? { taskId: input.taskId } : {}),
      ...(input.startStatus !== undefined ? { startStatus: input.startStatus } : {}),
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
    },
    notifications,
    summaryText,
  };
}

export function refreshEventRunSummary(raw: string, startStatus: string | null, error: string | null): EventRunSummary | null {
  let current: EventRunSummary;
  try {
    current = JSON.parse(raw) as EventRunSummary;
  } catch {
    return null;
  }
  if (!current || typeof current !== "object" || typeof current.summaryText !== "string" || current.outcome !== "created_task") return null;
  return buildEventRunSummary({
    outcome: "created_task",
    matchedRuleIndex: current.matchedRuleIndex,
    matchedRuleAction: current.matchedRuleAction,
    taskId: current.created?.taskId ?? current.updated?.taskId,
    artifactId: current.created?.artifactId,
    commentId: current.created?.commentId,
    startStatus,
    templateId: current.updated?.templateId,
    error,
  });
}
