import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import type { SheetLens } from "@/lib/sheet-lens";
import type { SheetFeedBlock } from "./sheet-feed";
import type { SheetStageFold } from "./sheet-types";

type RunLike = Pick<StageRunDto, "kind" | "driverType" | "paseoAgentId" | "paseoEndpointGeneration">;

export function hasAgentChatHistory(runs: readonly RunLike[]): boolean {
  return runs.some(
    (run) =>
      run.kind === "agent"
      && (run.driverType === "webhook" || (Boolean(run.paseoAgentId) && run.paseoEndpointGeneration != null)),
  );
}

export function resolveSelectedStageId(
  selectedStageId: string | null,
  currentStageId: string | null,
  stages: readonly Pick<TaskStageDto, "id">[],
): string | null {
  if (!selectedStageId || selectedStageId === currentStageId) return null;
  return stages.some((stage) => stage.id === selectedStageId) ? selectedStageId : null;
}

export function isStageSelectable(
  stage: Pick<TaskStageDto, "id" | "status">,
  currentStageId: string | null,
  runs: readonly Pick<StageRunDto, "taskStageId">[],
): boolean {
  if (stage.id === currentStageId) return true;
  if (stage.status !== "pending") return true;
  return runs.some((run) => run.taskStageId === stage.id);
}

export function filterSheetBlocksByLens(
  blocks: readonly SheetFeedBlock[],
  lens: SheetLens,
): SheetFeedBlock[] {
  if (lens === "hybrid") return [...blocks];
  if (lens === "chat") {
    const out: SheetFeedBlock[] = [];
    for (const block of blocks) {
      if (block.kind === "chat" || block.kind === "processGroup" || block.kind === "local") {
        out.push(block);
      } else if (block.kind === "pairedComment") {
        out.push({ kind: "chat", key: block.key, item: block.item });
      }
    }
    return out;
  }
  return blocks.filter(
    (block) => block.kind === "commentGroup" || block.kind === "pairedComment" || block.kind === "local",
  );
}

export function findStageFolds(
  folds: readonly SheetStageFold[],
  stageId: string,
): SheetStageFold[] {
  return folds.filter((fold) => fold.stageId === stageId);
}
