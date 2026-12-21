export type StageEnvGap = "connection" | "cwd" | "model";

const ORDER: readonly StageEnvGap[] = ["connection", "cwd", "model"];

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

/** One sentence listing every gap and where to fill it. Callers only pass a non-empty list. */
export function stageEnvMissingText(gaps: readonly StageEnvGap[]): { zh: string; en: string } {
  const present = ORDER.filter((gap) => gaps.includes(gap));
  return {
    zh: `${present.map((gap) => COPY[gap].zh).join("；")}。也可在任务详情把任务移到已配好环境的其他项目。`,
    en: `${present.map((gap) => COPY[gap].en).join("; ")}. Or move the task to another project that already has this environment.`,
  };
}

/** Config field names for the missing gaps, matching project and stage DTO keys. */
export function stageEnvMissingFields(gaps: readonly StageEnvGap[]): string {
  const fields: Record<StageEnvGap, string> = {
    connection: "connectionId",
    cwd: "cwd",
    model: "modelCandidates",
  };
  return ORDER.filter((gap) => gaps.includes(gap)).map((gap) => fields[gap]).join(", ");
}
