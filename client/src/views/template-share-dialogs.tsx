import { useEffect, useRef, useState, type FormEvent } from "react";
import type { TemplateImportPreview, TemplateImportRoleMatch, TemplateShare, PortableTemplate } from "@shared/template-share";
import { MAX_JSON_BYTES } from "@shared/dto/common";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { TemplatePromptCheck } from "@shared/template-prompt-lint";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { notify, usePending } from "@/components/ui/feedback";
import { Select } from "@/components/ui/select";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { TemplateImportDiff, type TemplateImportImpacts } from "./template-import-diff";
import type { TemplateDiff } from "@shared/template-diff";

type ShareDialogProps = { onClose: () => void; onCloseAutoFocus: (event: Event) => void };

type UpdatePreview = {
  mode?: "create" | "update";
  template?: PortableTemplate;
  roleMatches?: TemplateImportRoleMatch[];
  diff?: TemplateDiff;
  impacts?: TemplateImportImpacts | null;
  localOverridePositions?: number[];
  target?: { id: string; name: string; catalogConnectionId?: string | null; version?: number };
};

export function ImportTemplateDialog({ onClose, onCloseAutoFocus, onPreview, onImported, onConflictRefresh }: ShareDialogProps & {
  onPreview: (preview: TemplateImportPreview & { roleMatches?: TemplateImportRoleMatch[] }) => void;
  onImported?: (template: WorkflowTemplateDto, promptCheck?: TemplatePromptCheck) => void;
  onConflictRefresh?: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [targetId, setTargetId] = useState("");
  const [templates, setTemplates] = useState<Array<{ id: string; name: string }>>([]);
  const [review, setReview] = useState<UpdatePreview | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const focusReviewAfterConflict = useRef(false);
  const fileTicket = useRef(0);
  const active = useRef<AbortController | null>(null);
  const preview = usePending();
  useEffect(() => () => { fileTicket.current += 1; active.current?.abort(); }, []);
  useEffect(() => {
    if (!preview.pending && focusReviewAfterConflict.current) {
      focusReviewAfterConflict.current = false;
      reviewButton.current?.focus();
    }
  }, [preview.pending]);

  async function readFile(chosen: File) {
    const ticket = ++fileTicket.current;
    setError(null);
    if (!/\.(json|ya?ml)$/i.test(chosen.name) || chosen.size > MAX_JSON_BYTES) {
      setReading(false);
      setError(message("templateFileType"));
      return;
    }
    setReading(true);
    try {
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await chosen.arrayBuffer());
      if (ticket !== fileTicket.current) return;
      setText(contents);
      setFileName(chosen.name);
    } catch {
      if (ticket === fileTicket.current) setError(message("templateFileReadFailed"));
    } finally {
      if (ticket === fileTicket.current) setReading(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (reading || preview.pending || !text.trim()) return;
    if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
      setError(message("templateJsonTooLarge"));
      return;
    }
    if (!preview.begin()) return;
    setError(null);
    const request = new AbortController();
    active.current = request;
    try {
      const query = targetId ? `?targetTemplateId=${encodeURIComponent(targetId)}` : "";
      const result = await api.request<TemplateImportPreview & UpdatePreview>(`/api/templates/import/preview${query}`, { method: "POST", body: text, signal: request.signal });
      if (request.signal.aborted) return;
      if (result.mode === "update" && result.diff) setReview(result);
      else onPreview(result);
    } catch (issue) {
      if (!request.signal.aborted) setError(errorText(issue));
    } finally {
      if (!request.signal.aborted) preview.end();
    }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={t("templateImport")}
    description={t("templateImportStepOne")}
    className="template-share-dialog" onCloseAutoFocus={onCloseAutoFocus}>
    <form className="form-grid" onSubmit={(event) => void submit(event)}>
      <div className="detail-actions">
        <input ref={file} type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml" className="sr-only" tabIndex={-1} aria-label={t("templateChooseFile")} onChange={(event) => {
          const chosen = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (chosen) void readFile(chosen);
        }} />
        <Button type="button" variant="outline" disabled={preview.pending} onClick={() => file.current?.click()}>{t("templateChooseFile")}</Button>
        <span className="tiny break" role="status">{reading ? t("templateReadingFile") : fileName}</span>
      </div>
      <Field label={t("templateYamlOrJson")}>
        <textarea rows={7} value={text} readOnly={preview.pending} spellCheck={false} onChange={(event) => {
          fileTicket.current += 1;
          setReading(false);
          setFileName("");
          setText(event.target.value);
          setError(null);
        }} />
      </Field>
      <Field label={t("templateImportAsUpdate")}>
        <Select value={targetId} disabled={preview.pending} onChange={(event) => {
          const next = event.target.value;
          setTargetId(next);
          setReview(null);
        }} onFocus={() => {
          if (templates.length > 0) return;
          void api.request<{ templates: Array<{ id: string; name: string }> }>("/api/templates").then((result) => setTemplates(result.templates)).catch((issue: unknown) => setError(errorText(issue)));
        }}>
          <option value="">{t("templateImportAsNew")}</option>
          {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          {targetId && !templates.some((item) => item.id === targetId) ? <option value={targetId}>{targetId}</option> : null}
        </Select>
      </Field>
      {review?.diff ? <TemplateImportDiff language={language} diff={review.diff} impacts={review.impacts ?? null} localOverridePositions={review.localOverridePositions ?? []} roleMatches={review.roleMatches ?? []} /> : null}
      {review ? <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={() => setReview(null)}>{t("templateBack")}</Button>
        <Button type="button" disabled={preview.pending} onClick={() => void confirmUpdate()}>{preview.pending ? t("templateSaving") : t("templateConfirmUpdate")}</Button>
      </div> : null}
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={onClose}>{t("cancel")}</Button>
        <Button ref={reviewButton} type="submit" disabled={reading || preview.pending || !text.trim()}>{preview.pending ? t("templateChecking") : t("templateReviewAction")}</Button>
      </div>
    </form>
  </Dialog>;

  async function confirmUpdate() {
    if (!review?.target || !review.template || typeof review.target.version !== "number" || preview.pending || !preview.begin()) return;
    setError(null);
    try {
      const matchByPosition = new Map((review.roleMatches ?? []).map((item) => [item.position, item]));
      const stagesPayload = review.template.stages.map((stage) => {
        if (stage.kind !== "agent") return stage;
        const { roleName: _omitted, ...rest } = stage;
        const match = matchByPosition.get(stage.position);
        if (!match) return rest;
        if (match.status === "unmatched") return { ...rest, roleId: null };
        if (match.matchedRoleId) return { ...rest, roleId: match.matchedRoleId };
        return rest;
      });
      const saved = await api.request<{ template: WorkflowTemplateDto; promptCheck?: TemplatePromptCheck }>(`/api/templates/${encodeURIComponent(review.target.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...review.template, stages: stagesPayload, version: review.target.version, auditOrigin: "import" }),
      });
      onImported?.(saved.template, saved.promptCheck);
      onClose();
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 409) {
        setReview(null);
        setError(message("templateImportVersionConflict"));
        onConflictRefresh?.();
        void api.request<{ templates: Array<{ id: string; name: string }> }>("/api/templates")
          .then((result) => setTemplates(result.templates))
          .catch(() => undefined);
        focusReviewAfterConflict.current = true;
      } else {
        setError(errorText(issue));
      }
    } finally {
      preview.end();
    }
  }
}

export function ExportTemplateDialog({ id, onClose, onCloseAutoFocus }: ShareDialogProps & { id: string }) {
  const language = useLanguage();
  const t = useTranslator();
  const [share, setShare] = useState<TemplateShare | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [manualCopy, setManualCopy] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    api.request<TemplateShare>(`/api/templates/${encodeURIComponent(id)}/export`, { method: "POST", signal: request.signal })
      .then((value) => { if (!request.signal.aborted) setShare(value); })
      .catch((issue: unknown) => { if (!request.signal.aborted) setError(errorText(issue)); });
    return () => request.abort();
  }, [id]);

  const text = share ? JSON.stringify(share) : "";
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      notify(message("templateCopiedJson"));
    } catch {
      setManualCopy(true);
    }
  }
  function download() {
    if (!share) return;
    const filename = share.template.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "folio-template";
    const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${filename}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function copyYaml() {
    try {
      const yaml = await api.requestText(`/api/templates/${encodeURIComponent(id)}/export?format=yaml`, { method: "POST" });
      await navigator.clipboard.writeText(yaml);
      notify(message("templateCopiedYaml"));
    } catch (issue) {
      setError(errorText(issue));
    }
  }
  async function downloadYaml() {
    try {
      const yaml = await api.requestText(`/api/templates/${encodeURIComponent(id)}/export?format=yaml`, { method: "POST" });
      const filename = (share?.template.name ?? "folio-template").replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").trim() || "folio-template";
      const url = URL.createObjectURL(new Blob([yaml], { type: "text/yaml;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${filename}.yaml`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (issue) {
      setError(errorText(issue));
    }
  }
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={t("templateExportTitle")}
    description={t("templateExportDescription")}
    className="template-share-dialog" onCloseAutoFocus={onCloseAutoFocus}>
    <div className="form-grid">
      <p className="note">{t("templateExportPrivacy")}</p>
      {share ? <p className="break"><strong>{share.template.name}</strong> · {t("stageCount", share.template.stages.length)}</p> : null}
      {!share && !error ? <p className="tiny" role="status">{t("templateExportLoading")}</p> : null}
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {share && manualCopy ? <Field label={t("templateExportJson")} hint={t("templateExportManualCopy")}><textarea rows={4} readOnly value={text} onFocus={(event) => event.target.select()} /></Field> : null}
      <div className="detail-actions">
        <Button type="button" variant="ghost" onClick={onClose}>{t("templateMigrationClose")}</Button>
        <Button type="button" variant="outline" disabled={!share} onClick={() => void copy()}>{t("templateCopyJson")}</Button>
        <Button type="button" disabled={!share} onClick={download}>{t("templateDownloadJson")}</Button>
        <Button type="button" variant="outline" disabled={!share} onClick={() => void copyYaml()}>{t("templateCopyYaml")}</Button>
        <Button type="button" disabled={!share} onClick={() => void downloadYaml()}>{t("templateDownloadYaml")}</Button>
      </div>
    </div>
  </Dialog>;
}
