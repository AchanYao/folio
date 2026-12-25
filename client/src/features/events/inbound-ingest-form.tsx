import { useState, type FormEvent } from "react";
import type { EventSourceDto } from "@shared/dto/events";
import type { ProjectDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { usePending } from "@/components/ui/feedback";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type Language } from "@/lib/messages";
import { projectOptionText } from "@/lib/project-label";

export const EVENT_SOURCE_PRESETS = ["generic", "github", "jira", "chat_digest", "ticket"] as const;

export function InboundIngestForm({
  open,
  sources,
  projects,
  templates,
  onToggle,
  onResult,
  onRefreshLog,
}: {
  open: boolean;
  sources: EventSourceDto[];
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  onToggle: () => void;
  onResult: (status: string, taskId?: string) => void;
  onRefreshLog: () => Promise<void>;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [error, setError] = useState<DisplayText | null>(null);
  const [dryResult, setDryResult] = useState<DisplayText | null>(null);
  const op = usePending();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const dry = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("data-dry") === "1";
    const form = new FormData(event.currentTarget);
    const labels = splitList(String(form.get("labels") ?? ""));
    setError(null);
    const sourceId = String(form.get("sourceId") ?? "");
    const sourceTypeMode = String(form.get("sourceTypeMode") ?? "inherit");
    const customType = String(form.get("customType") ?? "").trim();
    if (sourceTypeMode === "inherit" && !sourceId) {
      setError(message("eventInheritNeedsType"));
      return;
    }
    if (sourceTypeMode === "custom" && !customType) {
      setError(message("eventCustomTypeEmpty"));
      return;
    }
    const payloadText = String(form.get("payload") ?? "").trim();
    let payload: Record<string, unknown> | undefined;
    if (payloadText) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadText);
      } catch {
        setError(message("eventPayloadBadJson"));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError(message("eventPayloadNotObject"));
        return;
      }
      payload = parsed as Record<string, unknown>;
    }
    const autoStartMode = String(form.get("autoStartMode") ?? "");
    const body: Record<string, unknown> = {
      sourceId: sourceId || null,
      externalKey: form.get("externalKey"),
      eventType: form.get("eventType"),
      title: form.get("title"),
      body: form.get("body") ?? "",
      externalUrl: form.get("externalUrl") ?? "",
      labels,
      projectId: form.get("projectId") || null,
      templateId: form.get("templateId") || null,
    };
    if (sourceTypeMode === "custom") body.sourceType = customType;
    else if (sourceTypeMode !== "inherit") body.sourceType = sourceTypeMode;
    if (String(form.get("deliveryId") ?? "").trim()) body.deliveryId = String(form.get("deliveryId")).trim();
    if (String(form.get("author") ?? "").trim()) body.author = String(form.get("author")).trim();
    if (String(form.get("priority") ?? "").trim()) body.priority = String(form.get("priority")).trim();
    if (payload) body.payload = payload;
    if (autoStartMode === "true") body.autoStart = true;
    if (autoStartMode === "false") body.autoStart = false;
    if (!op.begin()) return;
    setDryResult(null);
    try {
      if (dry) {
        const result = await api.request<{ summaryText: string; summaryTextByLanguage?: Record<Language, string> }>("/api/events/dry-run", { method: "POST", body: JSON.stringify(body) });
        setDryResult(result.summaryTextByLanguage ?? result.summaryText);
        return;
      }
      const result = await api.request<{ status: string; task: { id: string } | null }>("/api/events/ingest", {
        method: "POST",
        body: JSON.stringify(body),
      });
      onResult(result.status, result.task?.id);
    } catch (err) {
      setError(errorText(err));
      try {
        await onRefreshLog();
      } catch {
        // A failed refresh must not replace the delivery error already shown.
      }
    } finally {
      op.end();
    }
  }

  return (
    <section className="panel">
      <button type="button" className="disclosure" aria-expanded={open} disabled={op.pending} onClick={() => { setError(null); onToggle(); }}>
        {open ? t("eventHideIngest") : t("eventShowIngest")}
      </button>
      {open ? (
        <form className="form-grid form-narrow" onSubmit={submit}>
          <Field label={t("eventSourceLabel")}>
            <Select name="sourceId" defaultValue="">
              <option value="">{t("eventNoSourceBinding")}</option>
              {sources.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("eventSourceType")}>
            <Select name="sourceTypeMode" defaultValue="inherit">
              <option value="inherit">{t("eventInheritType")}</option>
              {EVENT_SOURCE_PRESETS.map((item) => <option key={item} value={item}>{item}</option>)}
              <option value="custom">{t("eventCustom")}</option>
            </Select>
          </Field>
          <Field label={t("eventCustomTypeHint")}><input name="customType" /></Field>
          <Field label={t("eventExternalKey")}><input name="externalKey" required placeholder="jira:PROJ-1" /></Field>
          <Field label={t("eventDeliveryId")}><input name="deliveryId" placeholder={t("eventDeliveryIdHint")} /></Field>
          <Field label={t("eventEventType")}><input name="eventType" required defaultValue="issue" /></Field>
          <Field label={t("title")}><input name="title" required /></Field>
          <Field label={t("eventBody")}><textarea name="body" /></Field>
          <Field label={t("eventExternalUrl")}><input name="externalUrl" /></Field>
          <Field label={t("eventAuthorOptional")}><input name="author" /></Field>
          <Field label={t("eventLabels")}><input name="labels" placeholder="folio, bug" /></Field>
          <Field label={t("eventPriorityOptional")}><input name="priority" /></Field>
          <Field label={t("eventExtraPayload")}><textarea name="payload" placeholder='{"department":"Alpha"}' /></Field>
          <Field label={t("project")}>
            <Select name="projectId" defaultValue="">
              <option value="">{t("eventFromRuleOrSource")}</option>
              {projects.filter((item) => !item.archivedAt).map((item) => (
                <option key={item.id} value={item.id}>{projectOptionText(item.name, item.isDefault, t("defaultProjectMark"))}</option>
              ))}
            </Select>
          </Field>
          <Field label={t("eventTemplate")}>
            <Select name="templateId" defaultValue="">
              <option value="">{t("eventFromRuleOrSource")}</option>
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("eventAutoStart")}>
            <Select name="autoStartMode" defaultValue="">
              <option value="">{t("eventInheritShort")}</option>
              <option value="true">{t("eventOn")}</option>
              <option value="false">{t("eventOff")}</option>
            </Select>
          </Field>
          {error ? <p className="note bad">{display(error, language)}</p> : null}
          {dryResult ? <p className="note" role="status">{display(dryResult, language)} {t("eventDryRunClean")}</p> : null}
          <div className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? t("eventDelivering") : t("eventDeliver")}</Button>
            <Button type="submit" data-dry="1" variant="outline" disabled={op.pending}>{op.pending ? t("eventDryRunWorking") : t("eventDryRun")}</Button>
            <Button type="button" variant="ghost" disabled={op.pending} onClick={onToggle}>{t("cancel")}</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function splitList(value: string): string[] {
  return value.split(/[,，、]/).map((item) => item.trim()).filter((item) => item.length > 0);
}
