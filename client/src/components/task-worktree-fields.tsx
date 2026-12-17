import type { ProjectDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useTranslator } from "@/lib/language";

export type WorktreeMode = "follow" | "on" | "off";

export function taskWorktreeMode(value: boolean | null | undefined): WorktreeMode {
  if (value === true) return "on";
  if (value === false) return "off";
  return "follow";
}

export function taskWorktreePayload(mode: WorktreeMode, base: string): { worktreeEnabled: boolean | null; worktreeBase: string | null } {
  return {
    worktreeEnabled: mode === "follow" ? null : mode === "on",
    worktreeBase: base === "" ? null : base,
  };
}

function effectiveTaskWorktree(mode: WorktreeMode, project: Pick<ProjectDto, "worktreeEnabled"> | undefined): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return project?.worktreeEnabled !== false;
}

export function TaskWorktreeFields({
  project,
  templates,
  templateId,
  stages,
  mode,
  base,
  onMode,
  onBase,
}: {
  project: Pick<ProjectDto, "worktreeEnabled" | "worktreeBase" | "defaultConnectionId" | "defaultCwd" | "defaultTemplateId"> | undefined;
  templates: WorkflowTemplateDto[];
  templateId: string;
  stages?: TaskStageDto[];
  mode: WorktreeMode;
  base: string;
  onMode: (mode: WorktreeMode) => void;
  onBase: (base: string) => void;
}) {
  const t = useTranslator();
  const enabled = effectiveTaskWorktree(mode, project);
  const current = project?.worktreeEnabled === false ? t("worktreeOff") : t("worktreeOn");
  const emptyLabel = project?.worktreeBase ? t("followProjectBase", project.worktreeBase) : t("followProjectPaseoDefault");
  const missingDir = !project?.defaultConnectionId || !(project.defaultCwd ?? "").trim();
  const selectedId = templateId || project?.defaultTemplateId || "";
  const template = templates.find((item) => item.id === selectedId);
  const isolateSource = stages ?? template?.stages;
  const noStartStage = enabled && isolateSource !== undefined && isolateSource.length > 0 && isolateSource.every((stage) => !stage.isolateWorkspace);
  return (
    <>
      <Field label={t("worktreeMode")}>
        <Select aria-label={t("worktreeMode")} value={mode} onChange={(event) => onMode(event.target.value as WorktreeMode)}>
          <option value="follow">{t("followProjectWorktree", current)}</option>
          <option value="on">{t("worktreeOn")}</option>
          <option value="off">{t("worktreeOff")}</option>
        </Select>
      </Field>
      {enabled ? (
        <WorktreeBaseField
          connectionId={project?.defaultConnectionId ?? ""}
          cwd={project?.defaultCwd ?? ""}
          value={base}
          emptyLabel={emptyLabel}
          onChange={onBase}
        />
      ) : (
        <Field label={t("worktreeBaseBranch")} hint={t("worktreeBaseUnused")}>
          <Select aria-label={t("worktreeBaseBranch")} value="" disabled>
            <option value="">{emptyLabel}</option>
          </Select>
        </Field>
      )}
      {enabled && missingDir ? <p className="note">{t("worktreeBaseNeedsProjectDir")}</p> : null}
      {noStartStage ? <p className="tiny" role="status">{t("worktreeNoStartStage")}</p> : null}
    </>
  );
}
