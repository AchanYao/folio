import { renderErrorHint } from "@shared/errors.js";
import { HttpError } from "./errors.js";

export type StageEnvGap = "connection" | "cwd" | "model";

export type StageEnvIssue = {
  position: number;
  name: string;
  gaps: StageEnvGap[];
  childTitle?: string;
};

const ORDER: readonly StageEnvGap[] = ["connection", "cwd", "model"];

const SHORT_COPY: Record<StageEnvGap, { zh: string; en: string }> = {
  connection: { zh: "缺宿主机连接", en: "missing host connection" },
  cwd: { zh: "缺工作目录", en: "missing working directory" },
  model: { zh: "缺模型", en: "missing model" },
};

const COPY: Record<StageEnvGap, { zh: string; en: string }> = {
  connection: {
    zh: "缺宿主机连接：到「总览 → 编辑项目」设置默认宿主机连接，或在「流程模板」该阶段单独指定",
    en: "Missing host connection: set the default host under Overview → Edit project, or set it on this stage in the workflow template",
  },
  cwd: {
    zh: "缺工作目录：到「设置 → 任务分发」或「总览 → 编辑项目」填写默认工作目录，或在「流程模板」该阶段单独指定",
    en: "Missing working directory: set the default directory under Settings → Task dispatch or Overview → Edit project, or set it on this stage in the workflow template",
  },
  model: {
    zh: "缺模型：到「总览 → 编辑项目」配置默认模型，或在「流程模板」为该阶段配置模型",
    en: "Missing model: set a default model under Overview → Edit project, or configure a model for this stage in the workflow template",
  },
};

function orderedGaps(gaps: readonly StageEnvGap[]): StageEnvGap[] {
  return ORDER.filter((gap) => gaps.includes(gap));
}

function issuePrefix(issue: StageEnvIssue): { zh: string; en: string } {
  const name = issue.name.trim() || `#${issue.position + 1}`;
  const childZh = issue.childTitle ? `子任务「${issue.childTitle}」` : "";
  const childEn = issue.childTitle ? `Subtask "${issue.childTitle}" ` : "";
  return {
    zh: `${childZh}第 ${issue.position + 1} 阶段「${name}」`,
    en: `${childEn}Stage ${issue.position + 1} "${name}"`,
  };
}

/** One sentence listing every gap and where to fill it. Callers only pass a non-empty list. */
export function stageEnvMissingText(gaps: readonly StageEnvGap[]): { zh: string; en: string } {
  const present = orderedGaps(gaps);
  return {
    zh: `${present.map((gap) => COPY[gap].zh).join("；")}。也可在任务详情把任务移到已配好环境的其他项目。`,
    en: `${present.map((gap) => COPY[gap].en).join("; ")}. Or move the task to another project that already has this environment.`,
  };
}

/** Stage-aware bilingual message aggregating every missing stage in order. */
export function stageEnvIssuesText(issues: readonly StageEnvIssue[]): { zh: string; en: string; gaps: StageEnvGap[] } {
  const ordered = [...issues].sort((a, b) => a.position - b.position);
  const gaps = orderedGaps(ordered.flatMap((issue) => issue.gaps));
  if (ordered.length === 1) {
    const only = ordered[0]!;
    const prefix = issuePrefix(only);
    const detail = stageEnvMissingText(only.gaps);
    return {
      zh: `${prefix.zh}：${detail.zh}`,
      en: `${prefix.en}: ${detail.en}`,
      gaps,
    };
  }
  const detail = stageEnvMissingText(gaps);
  const summaryZh = ordered.map((issue) => {
    const prefix = issuePrefix(issue);
    const labels = orderedGaps(issue.gaps).map((gap) => SHORT_COPY[gap].zh).join("、");
    return `${prefix.zh}（${labels}）`;
  }).join("；");
  const summaryEn = ordered.map((issue) => {
    const prefix = issuePrefix(issue);
    const labels = orderedGaps(issue.gaps).map((gap) => SHORT_COPY[gap].en).join(", ");
    return `${prefix.en} (${labels})`;
  }).join("; ");
  return {
    zh: `多个阶段缺少运行环境：${summaryZh}。${detail.zh}`,
    en: `Multiple stages are missing runtime environment: ${summaryEn}. ${detail.en}`,
    gaps,
  };
}

/** Config field names for the missing gaps, matching project and stage DTO keys. */
export function stageEnvMissingFields(gaps: readonly StageEnvGap[]): string {
  const fields: Record<StageEnvGap, string> = {
    connection: "connectionId",
    cwd: "cwd",
    model: "modelCandidates",
  };
  return orderedGaps(gaps).map((gap) => fields[gap]).join(", ");
}

/** Builds a structured 400 stage_env_missing error without stage prefixes. */
export function stageEnvError(gaps: readonly StageEnvGap[]): HttpError {
  const copy = stageEnvMissingText(gaps);
  const params = { fields: stageEnvMissingFields(gaps) };
  const error = new HttpError(400, "stage_env_missing", copy.zh, renderErrorHint("workflow.stage_env_missing", "zh", params), copy.en);
  error.errorKey = "workflow.stage_env_missing";
  error.errorParams = params;
  return error;
}

/** Builds a structured 400 stage_env_missing error aggregating all missing stages. */
export function stageEnvIssuesError(issues: readonly StageEnvIssue[]): HttpError {
  const copy = stageEnvIssuesText(issues);
  const params = { fields: stageEnvMissingFields(copy.gaps) };
  const error = new HttpError(400, "stage_env_missing", copy.zh, renderErrorHint("workflow.stage_env_missing", "zh", params), copy.en);
  error.errorKey = "workflow.stage_env_missing";
  error.errorParams = params;
  return error;
}
