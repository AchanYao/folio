import { TASK_PRIORITIES, TASK_STATUSES } from "@shared/vocab";
import type { ProjectDto, TaskTypeDto } from "@shared/dto/task";
import { TASK_TYPE_NONE_FILTER } from "@shared/task-types";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { taskPriorityLabel, taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { projectOptionText } from "@/lib/project-label";

export function BoardToolbar({
  projects,
  taskTypes,
  projectId,
  status,
  taskTypeId,
  priority,
  onlyWaiting,
  inboxCount,
  sort,
  onProject,
  onStatus,
  onTaskType,
  onPriority,
  onOnlyWaiting,
  onOpenInbox,
  onSort,
}: {
  projects: ProjectDto[];
  taskTypes: TaskTypeDto[];
  projectId: string;
  status: string;
  taskTypeId: string;
  priority: string;
  onlyWaiting: boolean;
  inboxCount: number;
  sort: "updated" | "priority";
  onProject: (id: string) => void;
  onStatus: (status: string) => void;
  onTaskType: (id: string) => void;
  onPriority: (priority: string) => void;
  onOnlyWaiting: (waiting: boolean) => void;
  onOpenInbox: () => void;
  onSort: (sort: "updated" | "priority") => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const visibleProjects = projects.filter((item) => !item.archivedAt || item.id === projectId);
  const enabledTypes = taskTypes.filter((item) => item.enabled);
  const historicalDisabledTypes = taskTypes.filter((item) => !item.enabled && ((item.taskCount ?? 0) > 0 || item.id === taskTypeId));

  return (
    <div className="toolbar">
      <Button
        type="button"
        className="waiting-filter"
        variant={onlyWaiting ? "default" : "outline"}
        aria-pressed={onlyWaiting}
        onClick={() => onOnlyWaiting(!onlyWaiting)}
      >
        {t("onlyWaitingDependencies")}
      </Button>
      {inboxCount > 0 ? (
        <Button type="button" variant="outline" onClick={onOpenInbox}>
          {t("openAttentionInbox", inboxCount)}
        </Button>
      ) : null}
      <Select aria-label={t("project")} value={projectId} onChange={(event) => onProject(event.target.value)}>
        <option value="">{t("allProjects")}</option>
        {visibleProjects.map((project) => (
          <option key={project.id} value={project.id}>
            {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"), Boolean(project.archivedAt), t("archivedProjectMark"))}
          </option>
        ))}
      </Select>
      <Select aria-label={t("status")} value={status} onChange={(event) => onStatus(event.target.value)}>
        <option value="">{t("allStatuses")}</option>
        {TASK_STATUSES.map((item) => (
          <option key={item} value={item}>{taskStatusLabel(item, language)}</option>
        ))}
      </Select>
      <Select aria-label={t("taskType")} value={taskTypeId} onChange={(event) => onTaskType(event.target.value)}>
        <option value="">{t("allTaskTypes")}</option>
        <option value={TASK_TYPE_NONE_FILTER}>{t("taskTypeNone")}</option>
        {enabledTypes.map((item) => (
          <option key={item.id} value={item.id}>{taskTypeOptionLabel(item, language)}</option>
        ))}
        {historicalDisabledTypes.map((item) => (
          <option key={item.id} value={item.id}>{taskTypeOptionLabel(item, language)}</option>
        ))}
      </Select>
      <Select aria-label={t("taskPriority")} value={priority} onChange={(event) => onPriority(event.target.value)}>
        <option value="">{t("allPriorities")}</option>
        {TASK_PRIORITIES.map((item) => (
          <option key={item} value={item}>{taskPriorityLabel(item, language)}</option>
        ))}
      </Select>
      <Select
        className="task-sort"
        aria-label={t("taskSort")}
        value={sort}
        onChange={(event) => onSort(event.target.value === "priority" ? "priority" : "updated")}
      >
        <option value="updated">{t("sortByUpdated")}</option>
        <option value="priority">{t("sortByPriority")}</option>
      </Select>
    </div>
  );
}
