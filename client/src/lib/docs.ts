import type { Language } from "./messages";

const WORKFLOW_DOCS_BASE = "https://github.com/AchanYao/folio/blob/main/docs";

export type WorkflowDocsSection = "send-back" | "auto-archive" | "reuse-stage-agent" | "workspace-isolation" | "delay";

export function workflowTemplateDocsUrl(language: Language, section?: WorkflowDocsSection): string {
  const suffix = language === "zh-CN" ? ".zh-CN" : "";
  return `${WORKFLOW_DOCS_BASE}/workflow-templates${suffix}.md${section ? `#${section}` : ""}`;
}
