import { useEffect, useRef, useState } from "react";
import { MessageSquarePlus } from "lucide-react";
import type {
  ReviewBriefAnnotationDto,
  ReviewBriefSectionDto,
} from "@shared/dto/review-brief";
import type { ReviewBriefAnnotationStatus } from "@shared/vocab";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { ActivityMarkdown } from "./activity-markdown";

export type LocalAnnotationDraft = {
  localId: string;
  anchorType: "section" | "excerpt";
  sectionId: string;
  sectionHeading: string;
  quote: string;
  body: string;
};

export type ActiveAnnotationComposer = {
  sectionId: string;
  sectionHeading: string;
  anchorType: "section" | "excerpt";
  quote: string;
  body: string;
  editingLocalId?: string;
};

type Props = {
  sections: ReviewBriefSectionDto[];
  annotations: ReviewBriefAnnotationDto[];
  drafts: LocalAnnotationDraft[];
  filter: "open" | "all" | "addressed";
  canAnnotate: boolean;
  canToggleStatus: boolean;
  togglingAnnotationId: string | null;
  composer: ActiveAnnotationComposer | null;
  locateRequest?: { sectionId: string; seq: number } | null;
  onOpenComposer: (next: ActiveAnnotationComposer | null) => void;
  onSaveDraft: (draft: ActiveAnnotationComposer) => void;
  onDeleteDraft: (localId: string) => void;
  onToggleAnnotationStatus: (annotation: ReviewBriefAnnotationDto, nextStatus: ReviewBriefAnnotationStatus) => void;
};

function annotationTone(status: ReviewBriefAnnotationStatus): BadgeTone {
  if (status === "open") return "warning";
  if (status === "addressed") return "success";
  return "neutral";
}

export function ReviewBriefSections({
  sections,
  annotations,
  drafts,
  filter,
  canAnnotate,
  canToggleStatus,
  togglingAnnotationId,
  composer,
  locateRequest,
  onOpenComposer,
  onSaveDraft,
  onDeleteDraft,
  onToggleAnnotationStatus,
}: Props) {
  const language = useLanguage();
  const t = useTranslator();
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const composerKey = composer
    ? `${composer.sectionId}:${composer.anchorType}:${composer.editingLocalId ?? "new"}:${composer.quote}`
    : null;
  useEffect(() => {
    if (composerKey) {
      composerTextareaRef.current?.focus();
    }
  }, [composerKey]);
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    sections.forEach((sec, index) => {
      initial[sec.id] = sec.collapsedByDefault !== undefined ? !sec.collapsedByDefault : index === 0;
    });
    return initial;
  });

  useEffect(() => {
    if (!locateRequest?.sectionId) return;
    setOpenMap((prev) => (prev[locateRequest.sectionId] ? prev : { ...prev, [locateRequest.sectionId]: true }));
    const target = sectionRefs.current[locateRequest.sectionId];
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [locateRequest]);

  function jumpToSection(sectionId: string) {
    setOpenMap((prev) => (prev[sectionId] ? prev : { ...prev, [sectionId]: true }));
    const target = sectionRefs.current[sectionId];
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  const filteredAnnotations = annotations.filter((item) => {
    if (filter === "open") return item.status === "open" && item.submittedMode !== "approve";
    if (filter === "addressed") return item.status !== "open";
    return true;
  });

  const sectionIds = new Set(sections.map((sec) => sec.id));
  const sectionIndexById = new Map(sections.map((sec, idx) => [sec.id, idx]));
  const orphanAnnotations = filteredAnnotations.filter((item) => !item.sectionId || !sectionIds.has(item.sectionId));

  function isSectionOpen(sec: ReviewBriefSectionDto, index: number): boolean {
    if (composer?.sectionId === sec.id) return true;
    if (Object.hasOwn(openMap, sec.id)) return openMap[sec.id]!;
    return sec.collapsedByDefault !== undefined ? !sec.collapsedByDefault : index === 0;
  }

  function renderPersistedAnnotation(ann: ReviewBriefAnnotationDto, showSectionJump = false) {
    const isApprovalNote = ann.submittedMode === "approve";
    const statusLabel = ann.status === "open"
      ? (isApprovalNote ? t("rbAnnotationStatusGuidance") : t("rbAnnotationStatusOpen"))
      : ann.status === "addressed"
        ? t("rbAnnotationStatusAddressed")
        : t("rbAnnotationStatusDismissed");
    const badgeTone: BadgeTone = ann.status === "open" && isApprovalNote ? "neutral" : annotationTone(ann.status);
    const modeLabel = isApprovalNote
      ? t("rbAnnotationModeApprove")
      : ann.submittedMode === "reject"
        ? t("rbAnnotationModeReject")
        : t("rbAnnotationModeAsk");
    const nextStatus: ReviewBriefAnnotationStatus = ann.status === "open" ? "addressed" : "open";
    const hasSectionTarget = Boolean(ann.sectionId && sectionIds.has(ann.sectionId));
    const sectionIndex = ann.sectionId ? sectionIndexById.get(ann.sectionId) : undefined;
    return (
      <div key={ann.id} className="rb-annotation" data-status={ann.status} data-mode={ann.submittedMode}>
        <div className="rb-annotation-head">
          <div className="rb-annotation-meta">
            <code className="mono">{ann.shortId}</code>
            <Badge tone={badgeTone}>{statusLabel}</Badge>
            <span className="tiny">
              {t("rbAnnotationMeta", modeLabel, ann.rev)} · {formatWhen(ann.createdAt, language)}
            </span>
            {hasSectionTarget && ann.sectionId && sectionIndex !== undefined ? (
              <button
                type="button"
                className="rb-annotation-jump-btn tiny"
                title={ann.sectionHeading || ann.sectionId}
                aria-label={t("rbLocateSectionAria", ann.sectionHeading || ann.sectionId)}
                onClick={() => jumpToSection(ann.sectionId!)}
              >
                {showSectionJump ? (ann.sectionHeading || `§${sectionIndex + 1}`) : `§${sectionIndex + 1}`}
              </button>
            ) : null}
            {ann.addressedInRev ? <span className="tiny">{t("rbAnnotationAddressedIn", ann.addressedInRev)}</span> : null}
          </div>
          {canToggleStatus ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="rb-annotation-toggle"
              disabled={togglingAnnotationId === ann.id}
              onClick={() => onToggleAnnotationStatus(ann, nextStatus)}
            >
              {ann.status === "open" ? t("rbAnnotationMarkResolved") : t("rbAnnotationReopen")}
            </Button>
          ) : null}
        </div>
        {ann.quote ? <blockquote className="rb-annotation-quote break">{ann.quote}</blockquote> : null}
        <p className="rb-annotation-body break">{ann.body}</p>
      </div>
    );
  }

  return (
    <div className="rb-sections">
      {sections.map((section, index) => {
        const secAnns = filteredAnnotations.filter((item) => item.sectionId === section.id);
        const secAllAnns = annotations.filter((item) => item.sectionId === section.id);
        const openCount = secAllAnns.filter((item) => item.status === "open" && item.submittedMode !== "approve").length;
        const approveCount = secAllAnns.filter((item) => item.status === "open" && item.submittedMode === "approve").length;
        const resolvedCount = secAllAnns.filter((item) => item.status !== "open").length;
        const secDrafts = drafts.filter((item) => item.sectionId === section.id);
        const open = isSectionOpen(section, index);
        const isEditingHere = composer?.sectionId === section.id;

        const metaParts = (
          <span className="rb-section-counts">
            {openCount > 0 ? <span className="rb-count-open">{t("rbSectionOpenCount", openCount)}</span> : null}
            {approveCount > 0 ? <span className="rb-count-approve">{t("rbSectionApproveCount", approveCount)}</span> : null}
            {secDrafts.length > 0 ? <span className="rb-count-draft">{t("rbSectionDraftCount", secDrafts.length)}</span> : null}
            {openCount === 0 && approveCount === 0 && secDrafts.length === 0 && resolvedCount > 0
              ? <span className="rb-count-resolved">{t("rbSectionResolvedCount", resolvedCount)}</span>
              : null}
          </span>
        );

        return (
          <div
            key={section.id}
            ref={(el) => { sectionRefs.current[section.id] = el; }}
            className="rb-section-wrap"
            data-has-annotate={canAnnotate ? "true" : undefined}
          >
            <Disclosure
              className="rb-section"
              open={open}
              onOpenChange={(next) => setOpenMap((prev) => ({ ...prev, [section.id]: next }))}
              summary={
                <span className="rb-section-heading">
                  <span className="rb-section-title break">{`${index + 1}. ${section.heading}`}</span>
                  {section.summary && !open ? <span className="rb-section-summary">{section.summary}</span> : null}
                </span>
              }
              meta={metaParts}
            >
              <div
                className="rb-section-body"
                data-brief-section-id={section.id}
                data-brief-section-heading={section.heading}
              >
                <ActivityMarkdown body={section.body} />
                {secAnns.length > 0 || secDrafts.length > 0 ? (
                  <div className="rb-annotation-list">
                    {secAnns.map((ann) => renderPersistedAnnotation(ann, false))}
                    {secDrafts.map((draft) => (
                      <div key={draft.localId} className="rb-annotation" data-status="draft">
                        <div className="rb-annotation-head">
                          <div className="rb-annotation-meta">
                            <Badge tone="primary">{t("rbDraftBadge")}</Badge>
                            <span className="tiny">
                              {draft.anchorType === "excerpt" ? t("rbDraftAnchorExcerpt") : t("rbDraftAnchorSection")}
                            </span>
                          </div>
                          {canAnnotate ? (
                            <div className="rb-draft-actions">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => onOpenComposer({
                                  sectionId: draft.sectionId,
                                  sectionHeading: draft.sectionHeading,
                                  anchorType: draft.anchorType,
                                  quote: draft.quote,
                                  body: draft.body,
                                  editingLocalId: draft.localId,
                                })}
                              >
                                {t("rbDraftEdit")}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => onDeleteDraft(draft.localId)}
                              >
                                {t("rbDraftDelete")}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                        {draft.quote ? <blockquote className="rb-annotation-quote break">{draft.quote}</blockquote> : null}
                        <p className="rb-annotation-body break">{draft.body}</p>
                      </div>
                    ))}
                  </div>
                ) : null}

                {isEditingHere && composer ? (
                  <div className="rb-inline-editor">
                    {composer.anchorType === "excerpt" && composer.quote ? (
                      <div className="rb-inline-quote-bar">
                        <span className="rb-inline-quote-text break">{t("rbDraftQuoteLabel", composer.quote)}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => onOpenComposer({ ...composer, anchorType: "section", quote: "" })}
                        >
                          {t("rbDraftRemoveQuote")}
                        </Button>
                      </div>
                    ) : null}
                    <textarea
                      ref={composerTextareaRef}
                      rows={3}
                      maxLength={4000}
                      aria-label={t("rbDraftTextareaAria")}
                      value={composer.body}
                      placeholder={t("rbDraftPlaceholder")}
                      onChange={(event) => onOpenComposer({ ...composer, body: event.target.value })}
                      onKeyDown={(event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          if (composer.body.trim()) onSaveDraft(composer);
                        }
                      }}
                    />
                    <div className="rb-inline-editor-foot">
                      <span className="tiny">
                        {composer.anchorType === "excerpt"
                          ? t("rbDraftAnchorHintExcerpt", section.heading)
                          : t("rbDraftAnchorHintSection", section.heading)}
                      </span>
                      <div className="rb-inline-editor-actions">
                        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenComposer(null)}>
                          {t("rbDraftCancel")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!composer.body.trim()}
                          onClick={() => onSaveDraft(composer)}
                        >
                          {composer.editingLocalId ? t("rbDraftUpdate") : t("rbDraftSave")}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </Disclosure>
            {canAnnotate ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="rb-section-annotate-btn"
                aria-label={`${t("rbAnnotateButton")} ${section.heading}`}
                onClick={() => {
                  setOpenMap((prev) => ({ ...prev, [section.id]: true }));
                  onOpenComposer({
                    sectionId: section.id,
                    sectionHeading: section.heading,
                    anchorType: "section",
                    quote: "",
                    body: "",
                  });
                }}
              >
                <MessageSquarePlus size={13} aria-hidden="true" />
                {t("rbAnnotateButton")}
              </Button>
            ) : null}
          </div>
        );
      })}
      {orphanAnnotations.length > 0 ? (
        <div className="rb-orphan-annotations">
          <div className="rb-orphan-title tiny">{t("rbOtherAnnotationsHeading")}</div>
          <div className="rb-annotation-list">
            {orphanAnnotations.map((ann) => renderPersistedAnnotation(ann, true))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
