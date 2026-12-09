export function selectPendingStage<T extends { id: string; status: string }>(
  currentStageId: string | null | undefined,
  stages: readonly T[],
): T | null {
  if (currentStageId) {
    const pointed = stages.find((stage) => stage.id === currentStageId && stage.status === "pending");
    if (pointed) return pointed;
  }
  return stages.find((stage) => stage.status !== "delivered" && stage.status !== "skipped") ?? null;
}
