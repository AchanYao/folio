import { reuseStageIds } from "@shared/template-diff.js";

export type BindableStage = {
  id: string;
  kind: string;
  name: string;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  role_id: string | null;
  shared_prompt_id?: string | null;
};

export function bindPortableStages(existing: readonly BindableStage[], stages: unknown): unknown {
  if (!Array.isArray(stages)) return stages;
  const records = stages.map((stage) => (stage && typeof stage === "object" && !Array.isArray(stage) ? stage as Record<string, unknown> : null));
  const explicit = records.some((stage) => typeof stage?.id === "string" && stage.id.trim().length > 0);
  const ids = explicit ? records.map((stage) => typeof stage?.id === "string" ? stage.id : undefined) : reuseStageIds(existing, records.map((stage) => ({
    kind: typeof stage?.kind === "string" ? stage.kind : "",
    name: typeof stage?.name === "string" ? stage.name : "",
  })));
  return records.map((stage, index) => {
    const id = ids[index];
    if (!stage || !id) return stages[index];
    const current = existing.find((item) => item.id === id);
    const next: Record<string, unknown> = { ...stage, id };
    if (!explicit && !Object.hasOwn(next, "allowAgentSubmitSetupProposal") && current) {
      next.allowAgentSubmitSetupProposal = current.allow_agent_submit_setup_proposal === 1;
    }
    if (!explicit && !Object.hasOwn(next, "allowAgentDispatch") && current) {
      next.allowAgentDispatch = current.allow_agent_dispatch === 1;
    }
    if (!explicit && !Object.hasOwn(next, "roleId") && current && current.kind === "agent" && current.role_id) {
      next.roleId = current.role_id;
    }
    if (stage.kind === "agent" && current?.kind === "agent" && current.shared_prompt_id && !Object.hasOwn(next, "sharedPromptId")) {
      next.sharedPromptId = current.shared_prompt_id;
    }
    return next;
  });
}
