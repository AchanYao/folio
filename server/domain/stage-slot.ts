import type { SlotWaitDto } from "@shared/dto/workflow.js";
import type { FolioStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import { presentSlotWaitForTask, type AdmissionEligibility } from "./resource-pools/admission.js";
import { presentStageResources } from "./resource-pools/demand.js";
import { presentResourceResumeForTask } from "./resource-pools/resume.js";

export { presentResourceResumeForTask, presentStageResources };
export { buildEffectivePoolContext } from "./resource-pools/context.js";

/**
 * Live explanation of why a task is waiting for resources (either first-time `waiting_slot`
 * or queued same-run resume). Derived from the exact unified admission engine.
 */
export function presentSlotWait(
  store: FolioStore,
  task: TaskRow,
  eligibility?: AdmissionEligibility,
): SlotWaitDto | null {
  return presentSlotWaitForTask(store, task, eligibility);
}

/** Triggers a single cross-project slot drain when one or more tasks changed stage resources. */
export async function drainTaskProjects(
  engine: { drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void> },
  store: FolioStore,
  taskIds: readonly string[],
): Promise<void> {
  if (taskIds.length === 0) return;
  const first = store.tasks.getTask(taskIds[0]!);
  await engine.drainWaitingSlots(first?.project_id ?? "", { deferRemote: true });
}
