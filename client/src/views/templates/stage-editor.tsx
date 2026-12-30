import type { ConnectionDto } from "@shared/dto/connection";
import type { RoleDto } from "@shared/dto/role";
import type { PromptTemplateDto } from "@shared/dto/prompt-template";
import type { ProjectDto } from "@shared/dto/task";
import type { ResourcePoolDto } from "@shared/resource-pools";
import { StagePromptEditor } from "@/features/prompt-templates/stage-prompt-editor";
import { supportsNativeSystemPrompt } from "@shared/system-prompt-support";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt";
import { MAX_STAGE_PROMPT_CHARS } from "@shared/template-prompt-lint";
import type { StageKind } from "@shared/vocab";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { catalogProjects } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { stageKindLabel } from "@/lib/labels";
import { display, type DisplayText } from "@/lib/messages";
import { modelChoices } from "@/lib/model-catalog";
import { dropEdge, reorderList, useListReorder } from "@/lib/reorder";
import { stageCatalogConnectionId } from "../template-catalog";
import { CandidateRow } from "./candidate-row";
import { DelayFields } from "./delay-fields";
import { advancedSummary, nextKey, replaceAt, sanitizeOnSwitch } from "./draft";
import { TemplateDocsLink } from "./shared";
import { StageResourceFields } from "./stage-resource-fields";
import type { Catalog, StageDraft } from "./types";

export function StageEditor({
  index,
  stage,
  followerName,
  connections,
  roles,
  prompts = [],
  catalogConnectionId,
  catalogFor,
  catalogError,
  catalogBusy,
  importing,
  canDelete,
  onChange,
  onMove,
  onDelete,
  earlier,
  onFetch,
  stageCount,
  resourcePools = [],
  resourcePoolsLoaded = true,
  resourcePoolsError = null,
  previewProject = null,
  templateId = null,
}: {
  index: number;
  stage: StageDraft;
  followerName: string | null;
  connections: ConnectionDto[];
  roles: RoleDto[];
  prompts?: PromptTemplateDto[];
  catalogConnectionId: string;
  catalogFor: (id: string) => Catalog | null;
  catalogError: { id: string; message: DisplayText } | null;
  catalogBusy: boolean;
  importing: boolean;
  canDelete: boolean;
  onChange: (patch: Partial<StageDraft>) => void;
  onMove: (delta: number) => void;
  onDelete: () => void;
  earlier: StageDraft[];
  onFetch: (connectionId: string) => void;
  stageCount: number;
  resourcePools?: ResourcePoolDto[];
  resourcePoolsLoaded?: boolean;
  resourcePoolsError?: DisplayText | null;
  previewProject?: ProjectDto | null;
  templateId?: string | null;
}) {
  const language = useLanguage(), t = useTranslator();
  const agent = stage.kind === "agent";
  const webhook = connections.some((item) => item.id === (stage.connectionId || previewProject?.defaultConnectionId) && item.driverType === "webhook");
  const promptCharCount = stage.promptTemplate.trim().length;
  const promptLengthHint = promptCharCount > MAX_STAGE_PROMPT_CHARS
    ? t("promptCheckStageHint", promptCharCount, MAX_STAGE_PROMPT_CHARS)
    : undefined;
  const candidateReorder = useListReorder<HTMLDivElement>((from, to) => {
    onChange({ candidates: reorderList(stage.candidates, from, to) });
  });
  const activeConnectionId = webhook ? "" : stageCatalogConnectionId(stage.connectionId, catalogConnectionId, connections.filter((item) => item.driverType !== "webhook").map((item) => item.id));
  const selectedRole = stage.roleId ? roles.find((item) => item.id === stage.roleId) ?? null : null;
  const fallbackProviders = stage.roleId && !webhook
    ? [...new Set(stage.candidates.map((item) => item.provider.trim()).filter((provider) => provider && !supportsNativeSystemPrompt(provider)))]
    : [];
  const catalog = activeConnectionId ? catalogFor(activeConnectionId) : null;
  const projects = catalog?.source === "live" ? catalogProjects(catalog) : [];
  const choices = modelChoices(catalog);
  const rejectTarget = <Field label={t("templateDefaultReject")}>
    <Select aria-label={t("templateDefaultReject")} value={earlier.some((item) => item.key === stage.defaultRejectKey) ? stage.defaultRejectKey ?? "" : ""} onChange={(event) => onChange({ defaultRejectKey: event.target.value || null })}>
      <option value="">{t("templateRejectUnspecified")}</option>
      {earlier.map((item, itemIndex) => <option key={item.key} value={item.key}>{itemIndex + 1}. {item.name || t("templateUnnamed")}</option>)}
    </Select>
  </Field>;
  const draggedCandidate = candidateReorder.sourceId == null ? -1 : stage.candidates.findIndex((item) => item.key === candidateReorder.sourceId);
  return (
    <fieldset className="stage-box">
      <div className="stage-head">
        <span className="stage-title">{t("templateStageHeading", index + 1)}</span>
        <div className="detail-actions">
          <Button type="button" size="sm" variant="ghost" disabled={index === 0} onClick={() => onMove(-1)}>{t("templateMoveUp")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={index + 1 >= stageCount} onClick={() => onMove(1)}>{t("templateMoveDown")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={!canDelete} onClick={onDelete}>{t("delete")}</Button>
        </div>
      </div>
      <div className="split stage-pair">
        <Field label={t("templateStageName")} required><input required value={stage.name} onChange={(event) => onChange({ name: event.target.value })} /></Field>
        <Field label={t("templateStageKind")} required>
          <Select value={stage.kind} onChange={(event) => {
            const kind = event.target.value as StageKind;
            onChange(kind === "agent" ? { kind } : { kind, sharedPromptId: "" });
          }}>
            {(["agent", "human_only", "delay"] as const).map((kind) => <option key={kind} value={kind}>{stageKindLabel(kind, language)}</option>)}
          </Select>
        </Field>
      </div>
      {stage.kind === "human_only" ? (
        <Field label={t("templateReviewNotes")} hint={promptLengthHint}>
          <textarea className="prompt-compact" rows={3} value={stage.promptTemplate} onChange={(event) => onChange({ promptTemplate: event.target.value })} />
        </Field>
      ) : null}
      {!agent && stage.promptTemplate.length > STAGE_PROMPT_MAX_LENGTH ? <p className="note bad" role="alert">{t("templateStagePromptLength")}</p> : null}
      {agent ? (
        <>
          {webhook ? <p className="tiny">{t("webhookTemplateModelHint")}</p> : <div className="section template-candidate-pool">
            <div className="pool-head">
              <h3>{t("templateCandidatePool")} <abbr className="req" title={t("required")}>*</abbr></h3>
              <div className="pool-tools">
                {stage.connectionId ? <span className="tiny">{t("templateHostOverridden")}</span> : null}
                {activeConnectionId ? (
                  <Button type="button" size="sm" variant="outline" disabled={catalogBusy} onClick={() => onFetch(activeConnectionId)}>{catalogBusy ? t("templateFetchingModels") : catalog ? t("templateRefreshModels") : t("templateFetchModels")}</Button>
                ) : null}
              </div>
            </div>
            {catalog?.fetchedAt ? <p className="tiny">{t("templateLastFetched", formatWhen(catalog.fetchedAt, language))}{catalog.source === "snapshot" ? t("templateSnapshotNote") : ""}</p> : null}
            {catalogError && catalogError.id === activeConnectionId ? (
              <p className="note bad" role="alert">{catalog ? t("templateRefreshFailed", display(catalogError.message, language)) : display(catalogError.message, language)}</p>
            ) : null}
            {activeConnectionId && !catalog && catalogError?.id !== activeConnectionId ? <p className="tiny">{t("templateModelsNotFetched")}</p> : null}
            {catalog && choices.length === 0 ? <p className="tiny">{t("templateNoModels")}</p> : null}
            {choices.length > 0 ? (
              <div className="candidate-head" aria-hidden="true">
                <span>{t("templateModelColumn")} <abbr className="req" title={t("required")}>*</abbr></span>
                <span>{t("templateModeColumn")}</span>
                <span>{t("templateThinkingColumn")}</span>
                <span />
              </div>
            ) : null}
            <div className="candidate-list" ref={candidateReorder.listRef}>
              {stage.candidates.map((candidate, candidateIndex) => {
                const edge = dropEdge(candidateIndex, stage.candidates.length, draggedCandidate < 0 ? null : draggedCandidate, candidateReorder.target);
                return (
                  <CandidateRow
                    key={candidate.key}
                    index={candidateIndex}
                    count={stage.candidates.length}
                    candidate={candidate}
                    catalog={catalog}
                    catalogConnectionId={activeConnectionId}
                    cwd={stage.cwd.trim()}
                    choices={choices}
                    importing={importing}
                    drop={edge}
                    dragging={draggedCandidate === candidateIndex}
                    onDragStart={candidateReorder.onHandlePointerDown}
                    onProvider={(provider) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, sanitizeOnSwitch(catalog, { ...candidate, provider, fast: undefined })) })}
                    onMode={(modeId) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, { ...candidate, modeId }) })}
                    onThinking={(thinkingOptionId) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, { ...candidate, thinkingOptionId }) })}
                    onFast={(fast) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, { ...candidate, fast }) })}
                    onMove={(delta) => onChange({ candidates: reorderList(stage.candidates, candidateIndex, candidateIndex + (delta > 0 ? delta + 1 : delta)) })}
                    onDelete={() => onChange({ candidates: stage.candidates.filter((_, item) => item !== candidateIndex) })}
                  />
                );
              })}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => onChange({ candidates: [...stage.candidates, { key: nextKey(), provider: "", modeId: "", thinkingOptionId: "" }] })}>{t("templateAddModel")}</Button>
          </div>}
          <div className="stage-role-picker">
            <Field label={t("stageBoundRole")}>
              <Select
                aria-label={t("stageBoundRole")}
                value={stage.roleId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  const match = roles.find((item) => item.id === nextId);
                  onChange({ roleId: nextId, roleName: match?.name ?? "" });
                }}
              >
                <option value="">{t("stageRoleUnbound")}</option>
                {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
                {stage.roleId && !selectedRole ? (
                  <option value={stage.roleId}>{stage.roleName ? t("roleDeletedNamed", stage.roleName) : t("roleDeletedLabel")}</option>
                ) : null}
              </Select>
            </Field>
            {selectedRole ? (
              <p className="tiny tabular-nums role-picker-summary">
                {selectedRole.description
                  ? t("stageRoleSummaryWithDesc", selectedRole.description, selectedRole.systemPrompt.length.toLocaleString())
                  : t("stageRoleSummaryCharsOnly", selectedRole.systemPrompt.length.toLocaleString())}
              </p>
            ) : null}
            {fallbackProviders.length > 0 ? (
              <p className="note warn">{t("stageRoleFallbackWarning", fallbackProviders.join(", "))}</p>
            ) : null}
          </div>
          <StagePromptEditor id={stage.sharedPromptId ?? ""} value={stage.promptTemplate} prompts={prompts} unboundHint={promptLengthHint}
            onBinding={(sharedPromptId) => onChange({ sharedPromptId })} onText={(promptTemplate) => onChange({ promptTemplate })} />
          <Disclosure className="stage-advanced" summary={advancedSummary(stage, followerName, connections, projects, earlier, language)}>
            <div className="stack">
              <Field label={t(connections.some((item) => item.driverType === "webhook") ? "templateExecutionTarget" : "templateOverrideConnection")}>
                <Select value={stage.connectionId} onChange={(event) => {
                  const connectionId = event.target.value;
                  const target = connections.find((item) => item.id === connectionId);
                  onChange({ connectionId, ...(target?.driverType === "webhook" ? { isolateWorkspace: false, cwd: "", candidates: [] } : {}) });
                }}>
                  <option value="">{t("templateUseProjectConnection")}</option>
                  {connections.map((item) => <option key={item.id} value={item.id}>{item.name}{item.driverType === "webhook" ? " · Webhook" : ""}</option>)}
                </Select>
              </Field>
              {!webhook && <>{catalog && catalog.source !== "live" ? <p className="tiny">{t("templateProjectsNotInSnapshot")}</p> : null}
              <Field label={t("templateChooseProject")}>
                <Select aria-label={t("templateChooseProject")} value={projects.find((item) => item.rootPath === stage.cwd)?.id ?? ""} onChange={(event) => {
                  const id = event.target.value;
                  if (!id) {
                    if (projects.some((item) => item.rootPath === stage.cwd)) onChange({ cwd: "" });
                    return;
                  }
                  const project = projects.find((item) => item.id === id);
                  if (project) onChange({ cwd: project.rootPath });
                }}>
                  <option value="">{t("templateProjectUnbound")}</option>
                  {projects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
                </Select>
              </Field>
              <Field label={t("templateCustomDirectory")}>
                <input value={stage.cwd} placeholder={t("templateProjectDefaultDirectory")} onChange={(event) => onChange({ cwd: event.target.value })} />
              </Field>
              <label className="tiny"><input type="checkbox" checked={followerName ? true : stage.isolateWorkspace} disabled={Boolean(followerName)} onChange={(event) => onChange({ isolateWorkspace: event.target.checked })} /> {t("templateWorktreeStart")}</label>
              {followerName ? <p className="tiny">{t("templateWorktreeInherited", followerName)} <TemplateDocsLink language={language} section="workspace-isolation" /></p> : null}</>}
              <label className="tiny"><input type="checkbox" checked={stage.autoAdvance} onChange={(event) => onChange({ autoAdvance: event.target.checked })} /> {t("templateAutoAdvance")}</label>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentEditTask} onChange={(event) => onChange({ allowAgentEditTask: event.target.checked })} /> {t("templateAllowEditTask")}</label>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentSpawnTasks} onChange={(event) => onChange({ allowAgentSpawnTasks: event.target.checked })} /> {t("allowAgentSpawnTasks")}</label>
              <p className="tiny">{t("allowAgentSpawnRisk")}</p>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentEditFutureStages} onChange={(event) => onChange({ allowAgentEditFutureStages: event.target.checked })} />{t("allowAgentFutureStages")}</label>
              {rejectTarget}
              <div className="split">
                <Field label={t("templateTimeoutThreshold")} hint={t("templateTimeoutRange")}>
                  <input aria-label={t("templateTimeoutThreshold")} type="text" inputMode="numeric"
                    placeholder={t("templateTimeoutDisabled")} value={stage.timeoutAmount}
                    onChange={(event) => onChange({ timeoutAmount: event.target.value })} />
                </Field>
                <Field label={t("templateTimeoutUnit")}>
                  <Select aria-label={t("templateTimeoutUnit")} disabled={stage.timeoutAmount.trim() === ""} value={stage.timeoutUnit}
                    onChange={(event) => onChange({ timeoutUnit: event.target.value as StageDraft["timeoutUnit"] })}>
                    <option value="seconds">{t("templateTimeoutSeconds")}</option>
                    <option value="minutes">{t("templateTimeoutMinutes")}</option>
                    <option value="hours">{t("templateTimeoutHours")}</option>
                    <option value="days">{t("templateTimeoutDays")}</option>
                  </Select>
                </Field>
              </div>
              {stage.timeoutAmount.trim() !== "" ? (
                <Field label={t("templateTimeoutEscalation")}>
                  <Select aria-label={t("templateTimeoutEscalation")} value={stage.timeoutEscalation}
                    onChange={(event) => onChange({ timeoutEscalation: event.target.value as StageDraft["timeoutEscalation"] })}>
                    <option value="inbox">{t("templateTimeoutInbox")}</option>
                    <option value="inbox_and_notify">{t("templateTimeoutInboxNotify")}</option>
                  </Select>
                </Field>
              ) : null}
              <StageResourceFields
                stage={stage}
                connections={connections}
                resourcePools={resourcePools}
                resourcePoolsLoaded={resourcePoolsLoaded}
                resourcePoolsError={resourcePoolsError}
                previewProject={previewProject}
                templateId={templateId}
                onChange={onChange}
              />
            </div>
          </Disclosure>
        </>
      ) : null}
      {stage.kind === "delay" ? (
        <DelayFields stage={stage} onChange={onChange} />
      ) : null}
      {importing && stage.kind === "delay" ? <Field label={t("templateStageNotes")} hint={promptLengthHint}>
        <textarea className="prompt-compact" rows={3} value={stage.promptTemplate} onChange={(event) => onChange({ promptTemplate: event.target.value })} />
      </Field> : null}
      {(importing || stage.defaultRejectKey) && !agent && earlier.length > 0 ? rejectTarget : null}
    </fieldset>
  );
}
