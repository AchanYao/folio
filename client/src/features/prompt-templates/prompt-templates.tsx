import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { PROMPT_TEMPLATE_MAX_COUNT, type PromptLengthConflicts, type PromptTemplateDto, type PromptTemplateReferencesDto } from "@shared/dto/prompt-template";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { notify, usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import type { TemplatesTab } from "@/lib/page-route";
import { DeletePromptTemplateDialog } from "./delete-prompt-template-dialog";
import { listPromptTemplates, promptTemplatePath, promptTemplateReferences, promptTemplatesPath } from "./prompt-api";
import { PromptReferenceList } from "./prompt-reference-list";
import { PromptTemplateForm, type PromptDraft } from "./prompt-template-form";
import { TemplatesHeader } from "./templates-header";

const blank = (): PromptDraft => ({ id: null, version: null, name: "", description: "", content: "" });

export function PromptTemplates({ onTab, onOpenTask, onChanged }: { onTab: (tab: TemplatesTab) => void; onOpenTask?: (id: string) => void; onChanged?: () => void }) {
  const t = useTranslator(), language = useLanguage();
  const [rows, setRows] = useState<PromptTemplateDto[] | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pageError, setPageError] = useState<DisplayText | null>(null);
  const [selectedId, select] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const [baseline, setBaseline] = useState<PromptDraft | null>(null);
  const [formError, setFormError] = useState<DisplayText | null>(null);
  const [conflicts, setConflicts] = useState<PromptLengthConflicts | null>(null);
  const [latest, setLatest] = useState<PromptTemplateDto | null>(null);
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [deleting, setDeleting] = useState<PromptTemplateDto | null>(null);
  const deleteLink = useRef<HTMLButtonElement>(null);
  const keepDraft = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const op = usePending();
  const selected = rows?.find((row) => row.id === selectedId) ?? rows?.[0];
  const dirty = Boolean(draft && baseline && (draft.name !== baseline.name || draft.description !== baseline.description || draft.content !== baseline.content));

  useEffect(() => {
    let active = true;
    listPromptTemplates().then((data) => { if (active) setRows(data); }, (err: unknown) => { if (active) setPageError(errorText(err)); });
    return () => { active = false; };
  }, [loadAttempt]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function change(next: () => void) {
    if (op.pending) return;
    if (dirty) setDiscard(() => next); else next();
  }

  function begin(next: PromptDraft | null) {
    setFormError(null); setConflicts(null); setLatest(null); setConflictVersion(null);
    setDraft(next); setBaseline(next);
  }

  function updateRow(row: PromptTemplateDto) {
    setRows((previous) => previous?.some((item) => item.id === row.id)
      ? previous.map((item) => item.id === row.id ? row : item) : [...(previous ?? []), row]);
  }

  async function loadLatest(id: string) {
    setFormError(null);
    try {
      const { promptTemplate } = await api.request<{ promptTemplate: PromptTemplateDto }>(promptTemplatePath(id));
      setLatest(promptTemplate); setConflictVersion(promptTemplate.version); updateRow(promptTemplate);
    } catch (err) { setFormError(errorText(err)); }
  }

  async function save() {
    if (!draft || conflictVersion !== null || !op.begin()) return;
    setFormError(null); setConflicts(null);
    try {
      const { id, version, ...fields } = draft;
      const { promptTemplate } = await api.request<{ promptTemplate: PromptTemplateDto }>(id ? promptTemplatePath(id) : promptTemplatesPath, {
        method: id ? "PATCH" : "POST", body: JSON.stringify(id ? { ...fields, version } : fields),
      });
      updateRow(promptTemplate); select(promptTemplate.id); begin(null); onChanged?.();
      notify(message("promptTemplateSaved"));
    } catch (err) {
      if (err instanceof ApiError && err.code === "conflict" && draft.id && typeof err.details?.version === "number") {
        setConflictVersion(err.details.version);
        await loadLatest(draft.id);
      } else {
        setFormError(errorText(err));
        if (err instanceof ApiError && err.code === "prompt_too_long" && Array.isArray(err.details?.conflicts)) {
          setConflicts({ conflicts: err.details.conflicts as PromptLengthConflicts["conflicts"], omittedCount: Number(err.details.omittedCount ?? 0) });
        }
      }
    } finally { op.end(); }
  }

  const count = rows?.length ?? 0;
  return <div className="stack page-wrap wide roles-page prompt-templates-page" data-mobile-view={mobileDetail ? "detail" : "list"}>
    <TemplatesHeader tab="prompts" onTab={(tab) => { if (tab !== "prompts") change(() => onTab(tab)); }}>
      <Button type="button" disabled={!rows || op.pending || count >= PROMPT_TEMPLATE_MAX_COUNT} onClick={() => change(() => { begin(blank()); setMobileDetail(true); })}>{t("promptTemplateNew")}</Button>
    </TemplatesHeader>
    {pageError ? <div className="note bad" role="alert">{display(pageError, language)} <Button type="button" variant="outline" onClick={() => { setPageError(null); setLoadAttempt((n) => n + 1); }}>{t("retry")}</Button></div> : null}
    <div className="master roles-master" data-mobile-view={mobileDetail ? "detail" : "list"}>
      <section className="panel roles-list-panel">
        <div className="pool-head"><h3 ref={listHeading} tabIndex={-1}>{t("promptTemplatesTab")}</h3><span className="tiny tabular-nums">{t("promptTemplateCount", count, PROMPT_TEMPLATE_MAX_COUNT)}</span></div>
        {!rows && !pageError ? <p className="tiny" role="status">{t("promptTemplatesLoading")}</p> : null}
        {rows?.length === 0 ? <p className="tiny">{t("promptTemplateEmpty")}</p> : null}
        {rows?.map((row) => <button key={row.id} className="row-link role-row" type="button" data-active={(draft ? draft.id : selected?.id) === row.id}
          onClick={() => change(() => { begin(null); select(row.id); setMobileDetail(true); requestAnimationFrame(() => heading.current?.focus()); })}>
          <span className="row-title break">{row.name}</span>
          {row.description ? <span className="tiny role-row-desc break">{row.description}</span> : null}
          <span className="tiny tabular-nums">{t("promptTemplateWorkflowCount", row.workflowStageCount)}{row.outdatedTaskStageCount ? ` · ${t("promptTemplateOutdatedCount", row.outdatedTaskStageCount)}` : row.openTaskStageCount ? ` · ${t("promptTemplateOpenCount", row.openTaskStageCount)}` : ""}</span>
        </button>)}
      </section>
      <section className="panel roles-detail-panel">
        <div className="roles-mobile-back"><Button type="button" variant="ghost" onClick={() => change(() => { begin(null); setMobileDetail(false); requestAnimationFrame(() => listHeading.current?.focus()); })}>
          <ArrowLeft size={16} aria-hidden="true" />{t("promptTemplateBackToList")}
        </Button></div>
        {draft ? <PromptTemplateForm draft={draft} pending={op.pending} error={formError} conflicts={conflicts} latest={latest} conflictVersion={conflictVersion} onChange={setDraft}
          onSave={() => void save()} onCancel={() => change(() => { if (!draft.id) setMobileDetail(false); begin(null); })}
          onReloadLatest={() => { if (draft.id && op.begin()) void loadLatest(draft.id).finally(op.end); }}
          onUpdateBase={() => {
            if (!latest || !baseline) return;
            const nextBase = { id: latest.id, version: latest.version, name: latest.name, description: latest.description, content: latest.content };
            setBaseline(nextBase);
            setDraft({ ...nextBase,
              name: draft.name !== baseline.name ? draft.name : latest.name,
              description: draft.description !== baseline.description ? draft.description : latest.description,
              content: draft.content !== baseline.content ? draft.content : latest.content,
            });
            setConflictVersion(null); setLatest(null); setFormError(null);
          }} />
          : selected ? <div className="section">
            <div className="pool-head">
              <div className="role-detail-heading"><h3 ref={heading} tabIndex={-1} className="break role-detail-title">{selected.name}</h3>
                <span className="tiny tabular-nums">{t("promptTemplateVersionUpdated", selected.version, formatWhen(selected.updatedAt, language))}</span></div>
              <div className="detail-actions">
                <Button variant="outline" size="sm" onClick={() => { begin({ id: selected.id, version: selected.version, name: selected.name, description: selected.description, content: selected.content }); setMobileDetail(true); }}>{t("roleEdit")}</Button>
                <Button ref={deleteLink} variant="ghost" size="sm" className="role-delete-btn" onClick={() => setDeleting(selected)}>{t("delete")}</Button>
              </div>
            </div>
            {selected.description ? <p className="muted break">{selected.description}</p> : null}
            <div className="role-prompt-section">
              <div className="pool-head"><strong>{t("promptTemplateContent")}</strong><span className="tiny tabular-nums">{t("promptTemplateChars", selected.content.length.toLocaleString(language), STAGE_PROMPT_MAX_LENGTH.toLocaleString(language))}</span></div>
              <pre className="role-prompt-preview">{selected.content}</pre>
              <p className="tiny">{t("promptTemplateDeliveryNote")}</p>
            </div>
            <References key={`${selected.id}:${selected.version}`} row={selected} onOpenTask={onOpenTask} />
          </div> : <div className="empty"><h2>{t("promptTemplateChoose")}</h2></div>}
      </section>
    </div>
    {deleting ? <DeletePromptTemplateDialog row={deleting} returnFocus={deleteLink} onClose={() => setDeleting(null)} onDeleted={(id) => {
      setDeleting(null); select(null); setMobileDetail(false); setRows((items) => items?.filter((item) => item.id !== id) ?? []);
      onChanged?.(); notify(message("promptTemplateDeleted")); requestAnimationFrame(() => listHeading.current?.focus());
    }} /> : null}
    {discard ? <Dialog open onOpenChange={(open) => { if (!open) setDiscard(null); }} title={t("promptTemplateDiscardTitle")} className="prompt-template-dialog"
      onOpenAutoFocus={(event) => { event.preventDefault(); keepDraft.current?.focus(); }}>
      <div className="detail-actions"><Button ref={keepDraft} type="button" variant="ghost" onClick={() => setDiscard(null)}>{t("cancel")}</Button>
        <Button type="button" variant="danger" onClick={() => { setDiscard(null); discard(); }}>{t("promptTemplateDiscard")}</Button></div>
    </Dialog> : null}
  </div>;
}

function References({ row, onOpenTask }: { row: PromptTemplateDto; onOpenTask?: (id: string) => void }) {
  const t = useTranslator(), language = useLanguage();
  const [refs, setRefs] = useState<PromptTemplateReferencesDto | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let active = true;
    void promptTemplateReferences(row.id).then((data) => { if (active) setRefs(data); }, (err: unknown) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [open, row.id]);
  return <Disclosure open={open} onOpenChange={(next) => { setError(null); setOpen(next); }} summary={t("promptTemplateReferences")} meta={
    <span className="tabular-nums">{t("promptTemplateWorkflowCount", row.workflowStageCount)} · {t("promptTemplateOpenCount", row.openTaskStageCount)}{row.outdatedTaskStageCount ? ` · ${t("promptTemplateOutdatedCount", row.outdatedTaskStageCount)}` : ""}</span>
  }>
    {error ? <p className="note bad" role="alert">{display(error, language)}</p>
      : refs ? <PromptReferenceList refs={refs} version={row.version} onOpenTask={onOpenTask} /> : <p className="tiny" role="status">{t("roleReferencesLoading")}</p>}
  </Disclosure>;
}
