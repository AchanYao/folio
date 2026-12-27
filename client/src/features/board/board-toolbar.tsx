import { useId, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { TASK_PRIORITIES, TASK_STATUSES } from "@shared/vocab";
import type { ProjectDto, TaskTypeDto } from "@shared/dto/task";
import { TASK_TYPE_NONE_FILTER } from "@shared/task-types";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { taskPriorityLabel, taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { projectOptionText } from "@/lib/project-label";
import { useMinWidth } from "@/lib/use-min-width";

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
  const desktop = useMinWidth(961);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const panelId = useId();
  const visibleProjects = projects.filter((item) => !item.archivedAt || item.id === projectId);
  const enabledTypes = taskTypes.filter((item) => item.enabled);
  const historicalDisabledTypes = taskTypes.filter((item) => !item.enabled && ((item.taskCount ?? 0) > 0 || item.id === taskTypeId));
  // Count active secondary filters only; project sits on the primary row and sort is not a filter.
  const secondaryCount = (status ? 1 : 0) + (taskTypeId ? 1 : 0) + (priority ? 1 : 0) + (onlyWaiting ? 1 : 0);

  const waitingButton = (
    <Button
      type="button"
      className="waiting-filter"
      variant={onlyWaiting ? "default" : "outline"}
      aria-pressed={onlyWaiting}
      onClick={() => onOnlyWaiting(!onlyWaiting)}
    >
      {t("onlyWaitingDependencies")}
    </Button>
  );
  const inboxButton = inboxCount > 0 ? (
    <Button type="button" variant="outline" onClick={onOpenInbox}>
      {t("openAttentionInbox", inboxCount)}
    </Button>
  ) : null;
  const projectSelect = (
    <Select aria-label={t("project")} value={projectId} onChange={(event) => onProject(event.target.value)}>
      <option value="">{t("allProjects")}</option>
      {visibleProjects.map((project) => (
        <option key={project.id} value={project.id}>
          {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"), Boolean(project.archivedAt), t("archivedProjectMark"))}
        </option>
      ))}
    </Select>
  );
  const statusSelect = (
    <Select aria-label={t("status")} value={status} onChange={(event) => onStatus(event.target.value)}>
      <option value="">{t("allStatuses")}</option>
      {TASK_STATUSES.map((item) => (
        <option key={item} value={item}>{taskStatusLabel(item, language)}</option>
      ))}
    </Select>
  );
  const taskTypeSelect = (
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
  );
  const prioritySelect = (
    <Select aria-label={t("taskPriority")} value={priority} onChange={(event) => onPriority(event.target.value)}>
      <option value="">{t("allPriorities")}</option>
      {TASK_PRIORITIES.map((item) => (
        <option key={item} value={item}>{taskPriorityLabel(item, language)}</option>
      ))}
    </Select>
  );
  const sortSelect = (
    <Select
      className="task-sort"
      aria-label={t("taskSort")}
      value={sort}
      onChange={(event) => onSort(event.target.value === "priority" ? "priority" : "updated")}
    >
      <option value="updated">{t("sortByUpdated")}</option>
      <option value="priority">{t("sortByPriority")}</option>
    </Select>
  );

  if (desktop) {
    return (
      <div className="toolbar board-toolbar">
        {waitingButton}
        {inboxButton}
        {projectSelect}
        {statusSelect}
        {taskTypeSelect}
        {prioritySelect}
        {sortSelect}
      </div>
    );
  }

  return (
    <div className="toolbar board-toolbar" data-compact="true">
      <div className="board-toolbar-row">
        {projectSelect}
        <Button
          type="button"
          variant="outline"
          className="board-filter-toggle"
          data-active={secondaryCount > 0 ? "true" : undefined}
          aria-expanded={filtersOpen}
          aria-controls={panelId}
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span>{t("boardFilters")}</span>
          {secondaryCount > 0 ? <span className="board-filter-badge">{secondaryCount}</span> : null}
          <ChevronDown size={14} className="board-filter-chevron" aria-hidden="true" />
        </Button>
      </div>
      {filtersOpen ? (
        <div id={panelId} className="board-filter-panel">
          <div className="board-filter-grid">
            {statusSelect}
            {taskTypeSelect}
            {prioritySelect}
            {sortSelect}
          </div>
          <div className="board-filter-actions">
            {waitingButton}
            {inboxButton}
          </div>
        </div>
      ) : null}
    </div>
  );
}
