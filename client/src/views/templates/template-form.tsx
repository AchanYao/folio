import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import { GripVertical } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { RoleDto } from "@shared/dto/role";
import type { PromptTemplateDto } from "@shared/dto/prompt-template";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { DEFAULT_HOST_WEIGHT, type ResourcePoolDto } from "@shared/resource-pools";
import { MAX_REJECT_LIMIT_PROMPT, rejectHardLimit } from "@shared/reject-policy";
import { effectiveStagePromptLength, STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt";
import { analyzeTemplatePrompts } from "@shared/template-prompt-lint";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { errorText, stageKindLabel } from "@/lib/labels";
import { display, message, type DisplayText } from "@/lib/messages";
import { dropEdge, reorderList, useListReorder } from "@/lib/reorder";
import { knownCatalogConnectionId, stageCatalogConnectionId } from "../template-catalog";
import { blankStage, catalogMismatches, draftRoles, fillMessage, isDraftIssue, serialize, stagePayload, withIsolation } from "./draft";
import { PolicyOption, TemplateDocsLink } from "./shared";
import { PromptCheckPanel } from "./prompt-check-panel";
import { StageEditor } from "./stage-editor";
import { ARCHIVE_OPTIONS, type Catalog, type EditorState, type StageDraft } from "./types";

export function TemplateForm({
  editor,
  templates,
  connections,
  roles: globalRoles,
  prompts,
  projects = [],
  resourcePools = [],
  resourcePoolsLoaded = true,
  resourcePoolsError = null,
  busy,
  duplicateName,
  reviewHeading,
  initialStagePosition,
  onChange,
  onChanged,
  onSave,
  onCancel,
  onCopy,
  onDelete,
}: {
  editor: EditorState;
  templates: WorkflowTemplateDto[];
  connections: ConnectionDto[];
  roles: RoleDto[];
  prompts?: PromptTemplateDto[];
  projects?: ProjectDto[];
  resourcePools?: ResourcePoolDto[];
  resourcePoolsLoaded?: boolean;
  resourcePoolsError?: DisplayText | null;
  busy: boolean;
  duplicateName: boolean;
  reviewHeading: React.RefObject<HTMLHeadingElement | null>;
  initialStagePosition?: number | null;
  onChange: (next: EditorState | null | ((current: EditorState | null) => EditorState | null)) => void;
  onChanged?: () => void;
  onSave: (body: ReturnType<typeof serialize>) => void;
  onCancel: () => void;
  onCopy: () => void;
  onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const language = useLanguage(), t = useTranslator();
  const activeProjects = useMemo(() => projects.filter((item) => !item.archivedAt), [projects]);
  const [previewProjectId, setPreviewProjectId] = useState<string>(() => activeProjects[0]?.id ?? projects[0]?.id ?? "");
  const previewProjectTouchedRef = useRef(false);
  useEffect(() => {
    if (previewProjectTouchedRef.current) return;
    const fallback = activeProjects[0]?.id ?? projects[0]?.id ?? "";
    if (!previewProjectId && fallback) setPreviewProjectId(fallback);
  }, [activeProjects, projects, previewProjectId]);
  const previewProject = useMemo(
    () => projects.find((item) => item.id === previewProjectId) ?? null,
    [projects, previewProjectId],
  );
  const initialIndex = initialStagePosition != null
    ? Math.min(Math.max(0, initialStagePosition), Math.max(0, editor.stages.length - 1))
    : 0;
  const [stageKey, setStageKey] = useState(editor.stages[initialIndex]?.key ?? editor.stages[0]?.key);
  const [invalidKey, setInvalidKey] = useState<string>();
  const [validationError, setValidationError] = useState<DisplayText | { key: "sendBackInvalidThreshold" | "sendBackGuidanceTooLong" } | null>(null);
  const [liveCatalogs, setLiveCatalogs] = useState<Record<string, Catalog>>({});
  const [catalogError, setCatalogError] = useState<{ id: string; message: DisplayText } | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const catalogTicket = useRef(0);
  const consoleFrameRef = useRef<HTMLElement>(null);
  const promptLengths = useMemo(() => {
    const content = new Map(prompts?.map((item) => [item.id, item.content]));
    return editor.stages.map((item) => item.kind === "agent" && item.sharedPromptId && content.has(item.sharedPromptId)
      ? effectiveStagePromptLength(content.get(item.sharedPromptId), item.promptTemplate) : undefined);
  }, [editor.stages, prompts]);
  const overlong = editor.stages.findIndex((item, index) =>
    item.promptTemplate.length > STAGE_PROMPT_MAX_LENGTH || (promptLengths[index] ?? 0) > STAGE_PROMPT_MAX_LENGTH);
  useEffect(() => {
    if (initialStagePosition == null) return;
    const frame = consoleFrameRef.current;
    if (frame && typeof frame.scrollIntoView === "function") {
      frame.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [initialStagePosition]);
  const otherLintTemplates = useMemo(
    () => templates
      .filter((item) => editor.id === null || item.id !== editor.id)
      .map((item) => ({
        id: item.id,
        name: item.name,
        stages: item.stages.map((s) => ({
          position: s.position,
          name: s.name,
          promptTemplate: s.promptTemplate,
        })),
      })),
    [templates, editor.id],
  );
  const promptCheck = useMemo(
    () => analyzeTemplatePrompts(
      {
        id: editor.id,
        name: editor.name,
        stages: editor.stages.map((s, position) => ({
          position,
          name: s.name,
          promptTemplate: s.promptTemplate,
          effectivePromptLength: promptLengths[position],
        })),
      },
      otherLintTemplates,
    ),
    [editor.id, editor.name, editor.stages, otherLintTemplates, promptLengths],
  );
  const paseoConnections = connections.filter((item) => item.driverType !== "webhook");
  const connectionIds = paseoConnections.map((item) => item.id);
  const catalogSelectedId = knownCatalogConnectionId(editor.catalogConnectionId, connectionIds);
  const needsCatalog = editor.stages.some((stage) => stage.kind === "agent" && !connections.some((item) => item.id === stage.connectionId && item.driverType === "webhook"));
  const catalogBlocked = needsCatalog && !catalogSelectedId;
  const showCatalogControl = needsCatalog || (editor.catalogConnectionId !== "" && catalogSelectedId === "");
  const importing = Boolean(editor.importReview);
  function catalogFor(id: string): Catalog | null {
    const snapshot = connections.find((item) => item.id === id)?.modelCatalog ?? null;
    const live = liveCatalogs[id];
    if (live && snapshot) return { ...live, fetchedAt: snapshot.fetchedAt, source: "live" };
    if (live) return live;
    if (!snapshot) return null;
    return { providers: snapshot.providers, workspaces: [], fetchedAt: snapshot.fetchedAt, source: "snapshot" };
  }
  useEffect(() => {
    setLiveCatalogs((current) => {
      const ids = Object.keys(current);
      if (ids.length === 0) return current;
      let changed = false;
      const next = { ...current };
      for (const id of ids) {
        const connection = connections.find((item) => item.id === id);
        if (!connection?.modelCatalog) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [connections]);
  function reorderStages(from: number, to: number) {
    onChange((current) => {
      if (!current) return current;
      const stages = reorderList(current.stages, from, to);
      if (stages === current.stages) return current;
      return { ...current, stages: withIsolation(stages) };
    });
  }
  const stageReorder = useListReorder<HTMLElement>(reorderStages);
  function fetchCatalog(id: string) {
    if (!id) return;
    const mine = catalogTicket.current + 1;
    catalogTicket.current = mine;
    setCatalogBusy(true);
    setCatalogError(null);
    api.request<Catalog>(`/api/connections/${id}/catalog`).then((payload) => {
      if (mine !== catalogTicket.current) return;
      setLiveCatalogs((current) => ({ ...current, [id]: { ...payload, source: "live", fetchedAt: new Date().toISOString() } }));
      onChanged?.();
    }).catch((err: unknown) => {
      if (mine !== catalogTicket.current) return;
      setCatalogError({ id, message: errorText(err) });
    }).finally(() => {
      if (mine === catalogTicket.current) setCatalogBusy(false);
    });
  }
  function chooseCatalog(id: string) {
    if (!id) return;
    onChange((current) => current ? { ...current, catalogConnectionId: id } : current);
  }
  function patchStage(key: string, patch: Partial<StageDraft>) {
    onChange((current) => current ? { ...current, stages: withIsolation(current.stages.map((stage) => stage.key === key ? { ...stage, ...patch } : stage)) } : current);
  }
  const roles = draftRoles(editor.stages);
  const index = Math.max(0, editor.stages.findIndex((item) => item.key === stageKey));
  const stage = editor.stages[index];
  const maxRejects = Number(editor.maxRejects);
  const validThreshold = Number.isInteger(maxRejects) && maxRejects >= 1 && maxRejects <= 20;
  const archivesBoth = editor.archiveAgentOnStageDeliver && editor.archiveWorkspaceOnWorkflowComplete;
  const thresholdHint = validThreshold ? t("sendBackThresholdHint", rejectHardLimit(maxRejects)) : validationError !== null && typeof validationError === "object" && "key" in validationError && validationError.key === "sendBackInvalidThreshold" ? undefined : t("sendBackInvalidThreshold");
  function save() {
    if (busy || catalogBlocked || overlong >= 0) return;
    setValidationError(null);
    setInvalidKey(undefined);
    if (!editor.name.trim() || editor.name.trim().length > 80) {
      setValidationError(message("templateNameRequired"));
      return;
    }
    if (!validThreshold) {
      setValidationError({ key: "sendBackInvalidThreshold" });
      return;
    }
    if (editor.rejectLimitPrompt.trim().length > MAX_REJECT_LIMIT_PROMPT) {
      setValidationError({ key: "sendBackGuidanceTooLong" });
      return;
    }
    const stages = [];
    for (const [position, item] of editor.stages.entries()) {
      try {
        stages.push(stagePayload(item, position, editor.stages, editor.id ? item.sourceStageId : null));
      } catch (err) {
        setStageKey(item.key);
        setInvalidKey(item.key);
        const detail = isDraftIssue(err) ? err.text : err instanceof Error && err.message ? err.message : errorText(err);
        setValidationError(fillMessage("templateStageIssue", position + 1, item.name.trim() || message("templateUnnamed"), detail));
        return;
      }
    }
    onSave(serialize(editor, connectionIds, stages));
  }
  const draggedStage = stageReorder.sourceId == null ? -1 : editor.stages.findIndex((entry) => entry.key === stageReorder.sourceId);
  return (
    <form className="form-grid template-editor" noValidate onSubmit={(event: FormEvent) => {
      event.preventDefault();
      if (!importing) save();
    }}>
      {editor.importReview ? <section className="template-import-summary" aria-labelledby="template-import-title">
        <p className="tiny">{t("templateImportStep")}</p>
        <h3 id="template-import-title" ref={reviewHeading} tabIndex={-1}>{t("templateImportReviewTitle")}</h3>
        <p>{t("templateImportReviewBody")}</p>
        {duplicateName ? <p className="note">{t("templateImportDuplicateName")}</p> : null}
        {catalogBlocked ? <p className="note">{connections.length ? t("templateImportPickCatalog") : t("templateImportAddHost")}</p> : null}
        <ul className="template-import-checks">
          {editor.stages.map((item, position) => {
            const review = editor.importReview?.get(item.key);
            const hints = review?.rebindHints;
            const overrideKey = hints?.hadConnectionOverride && hints.hadCwdOverride ? "templateImportOverrideHostDir" as const : hints?.hadConnectionOverride ? "templateImportOverrideHost" as const : hints?.hadCwdOverride ? "templateImportOverrideDir" as const : null;
            const catalogId = stageCatalogConnectionId(item.connectionId, editor.catalogConnectionId, connectionIds);
            const catalog = catalogId ? catalogFor(catalogId) : null;
            const title = `${position + 1}. ${item.name || t("templateStageUnnamed")}`;
            const emptyPool = item.kind === "agent" && !connections.some((target) => target.id === item.connectionId && target.driverType === "webhook") && !item.candidates.some((candidate) => candidate.provider.trim());
            const unmatched = item.kind === "agent" && catalog && item.candidates.some((candidate) => catalogMismatches(catalog, candidate, language).length);
            const expired = item.kind === "delay" && item.delayMode === "absolute" && Date.parse(item.waitUntil) < Date.now();
            const reduced = review?.isolationReduced && roles.get(position)?.role === "follower";
            const roleMatch = review?.roleMatch;
            const hasRoleNote = roleMatch && (roleMatch.status === "matched" || roleMatch.status === "unmatched");
            if (overrideKey == null && !reduced && !emptyPool && !unmatched && !expired && !hasRoleNote) return null;
            return <li key={item.key}>
              <button type="button" className="template-import-jump" onClick={() => setStageKey(item.key)}>{title}</button>
              {roleMatch?.status === "matched" && roleMatch.matchedRoleName ? <div>{t("templateImportRoleMatched", roleMatch.matchedRoleName)}</div> : null}
              {roleMatch?.status === "unmatched" && roleMatch.roleName ? <div className="note warn">{t("templateImportRoleUnmatched", roleMatch.roleName)}</div> : null}
              {overrideKey && item.kind === "agent" ? <div>{t(overrideKey)}</div> : null}
              {reduced ? <div>{t("templateImportIsolationReduced")}</div> : null}
              {expired ? <div>{t("templateImportExpired")}</div> : null}
              {emptyPool ? <div>{t("templateImportEmptyPool", item.name || t("templateImportThisStage"))}</div> : null}
              {unmatched ? <div>{t("templateImportUnmatched")}</div> : null}
            </li>;
          })}
        </ul>
      </section> : null}
      <div className="flex justify-end"><TemplateDocsLink language={language} /></div>
      <div className="split template-head">
        <Field label={t("templateName")} required><input required value={editor.name} onChange={(event) => onChange({ ...editor, name: event.target.value })} /></Field>
        <Field label={t("description")}><textarea className="template-note" rows={2} value={editor.description} onChange={(event) => onChange({ ...editor, description: event.target.value })} /></Field>
      </div>
      <div className="form-grid">
        <div className="flex flex-wrap items-end gap-x-2 gap-y-1">
          <Field label={t("sendBackThreshold")} hint={thresholdHint}>
            <input aria-label={t("sendBackThreshold")} className="max-w-28" type="number" min={1} max={20} value={editor.maxRejects} onChange={(event) => onChange({ ...editor, maxRejects: event.target.value })} />
          </Field>
          <TemplateDocsLink language={language} section="send-back" />
        </div>
        <Field label={t("sendBackGuidance")}>
          <textarea aria-label={t("sendBackGuidance")} rows={3} maxLength={MAX_REJECT_LIMIT_PROMPT} placeholder={t("sendBackGuidancePlaceholder")} value={editor.rejectLimitPrompt} onChange={(event) => onChange({ ...editor, rejectLimitPrompt: event.target.value })} />
        </Field>
      </div>
      <fieldset className="template-archive">
        <legend className="tiny">{t("templateArchiveTitle")}</legend>
        <div className="split">
          {ARCHIVE_OPTIONS.map(({ key, label, hint }) => (
            <PolicyOption key={key} id={key} label={t(label)} checked={editor[key]}
              onChange={(checked) => onChange((current) => current && { ...current, [key]: checked })}
              hint={t(hint)} language={language} section="auto-archive"
              interaction={archivesBoth && key === "archiveWorkspaceOnWorkflowComplete" ? t("templateArchiveBothHint") : undefined} />
          ))}
        </div>
      </fieldset>
      <PolicyOption id="reuse-stage-agent" label={t("reuseStageAgent")} checked={editor.reuseStageAgent}
        onChange={(checked) => onChange((current) => current && { ...current, reuseStageAgent: checked })}
        hint={t("reuseStageAgentHint")} language={language} section="reuse-stage-agent"
        interaction={editor.archiveAgentOnStageDeliver ? t("reuseStageAgentArchiveHint") : undefined} />
      {showCatalogControl ? (
        <label className="tiny pool-host template-catalog">
          <span>{t("templateCatalogHost")}</span>
          <Select aria-label={t("templateCatalogHost")} value={catalogSelectedId} onChange={(event) => chooseCatalog(event.target.value)}>
            {catalogSelectedId === "" ? <option value="">{t("templateCatalogPlaceholder")}</option> : null}
            {paseoConnections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </label>
      ) : null}
      {projects.length > 0 && resourcePools.length > 0 ? (
        <div className="template-preview-project">
          <label className="tiny template-preview-project-label">
            <span>{t("templatePreviewProject")}</span>
            <Select
              size="sm"
              aria-label={t("templatePreviewProject")}
              value={previewProjectId}
              onChange={(event) => {
                previewProjectTouchedRef.current = true;
                setPreviewProjectId(event.target.value);
              }}
            >
              <option value="">{t("templatePreviewProjectNone")}</option>
              {projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.archivedAt ? t("resourcePoolArchivedSuffix", item.name) : item.name}
                </option>
              ))}
            </Select>
          </label>
          <span className="field-hint">{t("templatePreviewProjectHint")}</span>
        </div>
      ) : null}
      {validationError ? <p className="note bad" role="alert">{typeof validationError === "object" && "key" in validationError ? t(validationError.key, MAX_REJECT_LIMIT_PROMPT) : display(validationError, language)}</p> : null}
      <section className="console-frame" ref={consoleFrameRef} aria-label={t("templateStagesLabel")}>
        <div className="console-grid">
          <nav className="console-index template-stage-index" aria-label={t("templateStageIndex")} ref={stageReorder.listRef}>
            {editor.stages.map((item, position) => {
              const edge = dropEdge(position, editor.stages.length, draggedStage < 0 ? null : draggedStage, stageReorder.target);
              const name = item.name.trim() || t("templateStageUnnamed");
              const boundRoleName = item.kind === "agent" && item.roleId
                ? (globalRoles.find((entry) => entry.id === item.roleId)?.name ?? item.roleName ?? t("roleDeletedLabel"))
                : null;
              const boundPromptName = item.kind === "agent" && item.sharedPromptId ? prompts?.find((entry) => entry.id === item.sharedPromptId)?.name : undefined;
              return (
                <div key={item.key} className={`stage-index-item${edge ? ` is-drop-${edge}` : ""}${draggedStage === position ? " is-reorder-source" : ""}`} data-reorder-id={item.key} data-reorder-index={position} data-drop={edge ?? undefined}>
                  <button type="button" className="stage-index-select" aria-pressed={item.key === stage?.key} onClick={() => setStageKey(item.key)}>
                    <span className="stage-index">{position + 1}</span>
                    <span>
                      <strong>{name}</strong>
                      <small>
                        {invalidKey === item.key
                          ? t("templateNeedsFix")
                          : [
                              stageKindLabel(item.kind, language),
                              boundRoleName,
                              boundPromptName,
                              item.kind === "agent" && item.hostWeight !== DEFAULT_HOST_WEIGHT
                                ? t("templateStageWeightShort", item.hostWeight)
                                : null,
                            ].filter(Boolean).join(" · ")}
                      </small>
                    </span>
                  </button>
                  {editor.stages.length > 1 ? (
                    <button type="button" className="reorder-handle" tabIndex={-1} aria-label={t("templateDragStage", name)} onPointerDown={stageReorder.onHandlePointerDown}>
                      <GripVertical aria-hidden="true" size={16} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </nav>
          {stage && (
        <StageEditor
          key={stage.key}
          index={index}
          stage={stage}
          followerName={roles.get(index)?.role === "follower" ? (editor.stages[roles.get(index)?.ownerPosition ?? index]?.name.trim() || t("templateFollowerStage", (roles.get(index)?.ownerPosition ?? index) + 1)) : null}
          connections={connections}
          roles={globalRoles}
          prompts={prompts}
          catalogConnectionId={editor.catalogConnectionId}
          catalogFor={catalogFor}
          catalogError={catalogError}
          catalogBusy={catalogBusy}
          importing={importing}
          canDelete={editor.stages.length > 1}
          onChange={(patch) => patchStage(stage.key, patch)}
          stageCount={editor.stages.length}
          onMove={(delta) => reorderStages(index, index + (delta > 0 ? delta + 1 : delta))}
          onDelete={() => {
            setStageKey((editor.stages[index + 1] ?? editor.stages[index - 1])?.key);
            if (invalidKey === stage.key) {
              setInvalidKey(undefined);
              setValidationError(null);
            }
            onChange((current) => current ? { ...current, stages: withIsolation(current.stages.filter((item) => item.key !== stage.key)) } : current);
          }}
          earlier={editor.stages.slice(0, index)}
          onFetch={fetchCatalog}
          resourcePools={resourcePools}
          resourcePoolsLoaded={resourcePoolsLoaded}
          resourcePoolsError={resourcePoolsError}
          previewProject={previewProject}
          templateId={editor.id}
        />
          )}
        </div>
      </section>
      <PromptCheckPanel
        check={promptCheck}
        onJumpToStage={(position) => {
          const target = editor.stages[position];
          if (!target) return;
          setStageKey(target.key);
          const frame = consoleFrameRef.current;
          if (frame && typeof frame.scrollIntoView === "function") {
            frame.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }}
      />
      <Button type="button" variant="outline" disabled={editor.stages.length >= 30} onClick={() => {
        const next = blankStage("agent");
        setStageKey(next.key);
        onChange({ ...editor, stages: withIsolation([...editor.stages, next]) });
      }}>{t("templateAddStage")}</Button>
      <div className="detail-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{importing ? t("templateAbandonImport") : t("cancel")}</Button>
        {importing ? <Button type="button" disabled={busy || catalogBlocked || overlong >= 0} onClick={save}>{t("templateConfirmImport")}</Button>
          : <Button type="submit" disabled={busy || catalogBlocked || overlong >= 0}>{editor.id ? t("templateSave") : t("templateCreate")}</Button>}
        {overlong >= 0 && overlong !== index ? <span className="tiny" role="alert">{t("stagePromptTooLongOtherStage", overlong + 1, editor.stages[overlong]?.name || t("templateUnnamed"))}</span> : null}
        {catalogBlocked ? <span className="tiny">{t(connections.length === 0 ? "templateAddHost" : "templateChooseHost")}</span> : null}
        {!importing ? <>
          <Button type="button" variant="outline" onClick={onCopy}>{t("copy")}</Button>
          <Button type="button" variant={editor.id ? "quiet-danger" : "quiet"} size="sm" onClick={onDelete}>{editor.id ? t("templateDelete") : t("templateDiscardDraft")}</Button>
        </> : null}
      </div>
    </form>
  );
}
