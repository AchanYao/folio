import type { ModelCandidate } from "@shared/dto/connection.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { parseHistory } from "./model-switch-state.js";
import { candidates } from "./rules.js";

export function reentryCandidateIndex(store: FolioStore, taskId: string, stage: TaskStageRow): number {
  const list = candidates(stage);
  if (!list.length) return 0;
  const previous = store.runs.latestBoundStageAgent(taskId, stage.id);
  if (!previous) return 0;
  const provider = previous.provider?.trim() ?? "";
  if (!provider) return 0;
  const last = parseHistory(previous.fallback_history_json).at(-1);
  let config: { modeId: string | null; thinkingOptionId: string | null } | null = null;
  if (last && last.toProvider === provider) {
    config = { modeId: last.toModeId ?? null, thinkingOptionId: last.toThinkingOptionId ?? null };
  } else {
    const previousStage = previous.task_stage_id === stage.id ? stage : store.workflow.getTaskStage(previous.task_stage_id);
    const oldCandidate = previousStage ? candidates(previousStage)[previous.candidate_index] : undefined;
    if (oldCandidate?.provider === provider) {
      config = { modeId: oldCandidate.modeId ?? null, thinkingOptionId: oldCandidate.thinkingOptionId ?? null };
    }
  }
  const sameConfig = (item: ModelCandidate | undefined) => config !== null && item?.provider === provider
    && (item.modeId ?? null) === config.modeId && (item.thinkingOptionId ?? null) === config.thinkingOptionId;
  const sameIndex = Number.isInteger(previous.candidate_index) && previous.candidate_index >= 0 && previous.candidate_index < list.length
    ? previous.candidate_index : -1;
  if (sameIndex >= 0 && sameConfig(list[sameIndex])) return sameIndex;
  if (config !== null) {
    const exact = list.findIndex((item) => sameConfig(item));
    if (exact >= 0) return exact;
  }
  if (sameIndex >= 0 && list[sameIndex]?.provider === provider) return sameIndex;
  const byProvider = list.findIndex((item) => item.provider === provider);
  return byProvider >= 0 ? byProvider : 0;
}
