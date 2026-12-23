import type { FormEvent } from "react";
import {
  OUTBOUND_WEBHOOK_CORE_EVENT_TYPES,
  OUTBOUND_WEBHOOK_OPTIONAL_EVENT_TYPES,
  type OutboundWebhookDto,
  type OutboundWebhookEventType,
} from "@shared/dto/outbound-webhooks";
import type { ProjectDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useTranslator } from "@/lib/language";
import { projectOptionText } from "@/lib/project-label";

export type OutboundWebhookDraft = {
  id: string | null;
  version: number | null;
  name: string;
  url: string;
  projectId: string;
  projectDeleted: boolean;
  eventTypes: OutboundWebhookEventType[];
  signingSecret: string;
  maskedPreview: string;
};

export function blankOutboundDraft(): OutboundWebhookDraft {
  return {
    id: null,
    version: null,
    name: "",
    url: "",
    projectId: "",
    projectDeleted: false,
    eventTypes: [...OUTBOUND_WEBHOOK_CORE_EVENT_TYPES],
    signingSecret: "",
    maskedPreview: "",
  };
}

export function formatMaskedUrl(webhook: Pick<OutboundWebhookDto, "urlOrigin" | "hasUrlPathOrQuery">): string {
  return webhook.hasUrlPathOrQuery ? `${webhook.urlOrigin}/••••` : webhook.urlOrigin;
}

export function draftFromWebhook(webhook: OutboundWebhookDto): OutboundWebhookDraft {
  return {
    id: webhook.id,
    version: webhook.version,
    name: webhook.name,
    url: "",
    projectId: webhook.projectId ?? "",
    projectDeleted: webhook.projectDeleted,
    eventTypes: [...webhook.eventTypes],
    signingSecret: "",
    maskedPreview: formatMaskedUrl(webhook),
  };
}

export function eventCopyKeys(eventType: OutboundWebhookEventType) {
  switch (eventType) {
    case "inbox.entered":
      return { title: "outboundEventInboxTitle", desc: "outboundEventInboxDesc" } as const;
    case "stage.rejected":
      return { title: "outboundEventRejectedTitle", desc: "outboundEventRejectedDesc" } as const;
    case "stage.timeout_escalated":
      return { title: "outboundEventTimeoutTitle", desc: "outboundEventTimeoutDesc" } as const;
    case "workflow.completed":
      return { title: "outboundEventCompletedTitle", desc: "outboundEventCompletedDesc" } as const;
    case "task.closed":
      return { title: "outboundEventClosedTitle", desc: "outboundEventClosedDesc" } as const;
    case "stage.delivered":
      return { title: "outboundEventDeliveredTitle", desc: "outboundEventDeliveredDesc" } as const;
    case "stage.entered":
      return { title: "outboundEventEnteredTitle", desc: "outboundEventEnteredDesc" } as const;
  }
}

export function OutboundWebhookForm({
  draft,
  projects,
  pending,
  onChange,
  onSubmit,
  onCancel,
  onRequestRotate,
  onRequestDelete,
}: {
  draft: OutboundWebhookDraft;
  projects: ProjectDto[];
  pending: boolean;
  onChange: (next: OutboundWebhookDraft) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
  onRequestRotate: () => void;
  onRequestDelete: () => void;
}) {
  const t = useTranslator();
  const isEdit = draft.id !== null;
  const projectDeletedOptionActive = isEdit && draft.projectDeleted && draft.projectId !== ""
    && !projects.some((project) => project.id === draft.projectId);

  function toggleEvent(eventType: OutboundWebhookEventType) {
    const exists = draft.eventTypes.includes(eventType);
    const next = exists
      ? draft.eventTypes.filter((item) => item !== eventType)
      : [...draft.eventTypes, eventType];
    onChange({ ...draft, eventTypes: next });
  }

  return (
    <fieldset className="outbound-form-fieldset" disabled={pending}>
      <form className="form-grid" onSubmit={onSubmit}>
        <h3 className="outbound-form-title">
          {isEdit ? t("outboundEditTitle", draft.name) : t("outboundCreateTitle")}
        </h3>

        <Field label={t("outboundNameLabel")} required>
          <input
            value={draft.name}
            maxLength={80}
            required
            placeholder={t("outboundNamePlaceholder")}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        </Field>

        <Field
          label={t("outboundUrlFieldLabel")}
          required={!isEdit}
          hint={isEdit ? t("outboundUrlEditHint", draft.maskedPreview) : t("outboundUrlCreateHint")}
        >
          <input
            type="url"
            value={draft.url}
            required={!isEdit}
            maxLength={1000}
            autoComplete="off"
            placeholder={isEdit ? t("outboundUrlEditPlaceholder") : t("outboundUrlCreatePlaceholder")}
            onChange={(event) => onChange({ ...draft, url: event.target.value })}
          />
        </Field>

        <Field label={t("outboundProjectScopeLabel")} hint={t("outboundProjectScopeHint")}>
          <Select
            value={draft.projectId}
            onChange={(event) => onChange({ ...draft, projectId: event.target.value })}
          >
            {projectDeletedOptionActive ? (
              <option value={draft.projectId}>{t("outboundProjectDeletedOption")}</option>
            ) : null}
            <option value="">{t("outboundAllProjects")}</option>
            {projects
              .filter((project) => !project.archivedAt || project.id === draft.projectId)
              .map((project) => (
                <option key={project.id} value={project.id}>
                  {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"), Boolean(project.archivedAt), t("archivedProjectMark"))}
                </option>
              ))}
          </Select>
        </Field>

        <div className="field">
          <span className="field-label">
            {t("outboundCoreEventsLabel")}
            <abbr className="req" aria-hidden="true">*</abbr>
          </span>
          <div className="outbound-events-grid">
            {OUTBOUND_WEBHOOK_CORE_EVENT_TYPES.map((eventType) => {
              const copy = eventCopyKeys(eventType);
              const checked = draft.eventTypes.includes(eventType);
              return (
                <label key={eventType} className="outbound-event-choice" data-checked={checked ? "1" : "0"}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleEvent(eventType)}
                  />
                  <span className="outbound-event-choice-body">
                    <span className="outbound-event-choice-head">
                      <strong>{t(copy.title)}</strong>
                      <span className="mono tiny">{eventType}</span>
                    </span>
                    <span className="tiny">{t(copy.desc)}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <span className="field-hint">{t("outboundEventsHelper")}</span>
        </div>

        <Disclosure
          className="outbound-advanced-disclosure"
          summary={t("outboundAdvancedTitle")}
          meta={isEdit ? t("outboundAdvancedMetaEdit") : t("outboundAdvancedMetaCreate")}
          defaultOpen={draft.eventTypes.some((item) =>
            (OUTBOUND_WEBHOOK_OPTIONAL_EVENT_TYPES as readonly string[]).includes(item),
          )}
        >
          <div className="form-grid">
            <div className="field">
              <span className="field-label">{t("outboundOptionalEventsLabel")}</span>
              <div className="outbound-events-grid">
                {OUTBOUND_WEBHOOK_OPTIONAL_EVENT_TYPES.map((eventType) => {
                  const copy = eventCopyKeys(eventType);
                  const checked = draft.eventTypes.includes(eventType);
                  return (
                    <label key={eventType} className="outbound-event-choice" data-checked={checked ? "1" : "0"}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleEvent(eventType)}
                      />
                      <span className="outbound-event-choice-body">
                        <span className="outbound-event-choice-head">
                          <strong>{t(copy.title)}</strong>
                          <span className="mono tiny">{eventType}</span>
                        </span>
                        <span className="tiny">{t(copy.desc)}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            <Field
              label={isEdit ? t("outboundSecretEditLabel") : t("outboundSecretCreateLabel")}
              hint={isEdit ? t("outboundSecretHintEdit") : t("outboundSecretHintCreate")}
            >
              <input
                type="password"
                value={draft.signingSecret}
                maxLength={200}
                autoComplete="new-password"
                placeholder={isEdit ? t("outboundSecretEditPlaceholder") : t("outboundSecretCreatePlaceholder")}
                onChange={(event) => onChange({ ...draft, signingSecret: event.target.value })}
              />
            </Field>
          </div>
        </Disclosure>

        <div className="detail-actions">
          <Button type="submit" disabled={pending}>
            {pending ? t("eventWorking") : isEdit ? t("outboundSaveChanges") : t("outboundCreateSubmit")}
          </Button>
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>

        {isEdit ? (
          <div className="danger-row outbound-danger-zone">
            <div>
              <strong>{t("outboundDangerTitle")}</strong>
              <p className="tiny">{t("outboundDangerHint")}</p>
            </div>
            <div className="outbound-danger-actions">
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onRequestRotate}>
                {t("outboundRotateSecret")}
              </Button>
              <Button type="button" size="sm" variant="danger" disabled={pending} onClick={onRequestDelete}>
                {t("outboundDelete")}
              </Button>
            </div>
          </div>
        ) : null}
      </form>
    </fieldset>
  );
}
