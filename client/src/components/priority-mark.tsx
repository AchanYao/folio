import type { TaskPriority } from "@shared/types";
import { useLanguage } from "@/lib/language";
import { taskPriorityLabel } from "@/lib/labels";

export function PriorityMark({ priority }: { priority: Exclude<TaskPriority, "none"> }) {
  const language = useLanguage();
  return <span className="chip priority-mark" data-priority={priority}>{taskPriorityLabel(priority, language)}</span>;
}

export function PrioritySlot({ priority }: { priority: TaskPriority }) {
  const language = useLanguage();
  if (priority === "none") {
    return <span className="priority-quiet" aria-label={taskPriorityLabel("none", language)}>—</span>;
  }
  return <PriorityMark priority={priority} />;
}
