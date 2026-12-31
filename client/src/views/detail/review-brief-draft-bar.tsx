import { useTranslator } from "@/lib/language";
import type { ActiveAnnotationComposer, LocalAnnotationDraft } from "./review-brief-sections";

export function foldPendingComposerDraft(
  drafts: readonly LocalAnnotationDraft[],
  composer: ActiveAnnotationComposer | null,
): LocalAnnotationDraft[] {
  const pendingBody = composer?.body.trim() ?? "";
  if (!composer || !pendingBody) return [...drafts];
  if (composer.editingLocalId) {
    return drafts.map((item) => (item.localId === composer.editingLocalId
      ? { ...item, anchorType: composer.anchorType, quote: composer.quote, body: pendingBody }
      : item));
  }
  return [
    ...drafts,
    {
      localId: "pending-composer",
      anchorType: composer.anchorType,
      sectionId: composer.sectionId,
      sectionHeading: composer.sectionHeading,
      quote: composer.quote,
      body: pendingBody,
    },
  ];
}

type DraftBarProps = {
  drafts: readonly LocalAnnotationDraft[];
  disabled: boolean;
  onLocateSection: (sectionId: string) => void;
};

export function ReviewBriefPendingDraftBar({ drafts, disabled, onLocateSection }: DraftBarProps) {
  const t = useTranslator();
  if (drafts.length === 0) return null;
  return (
    <div className="rb-draft-bar" role="region" aria-label={t("rbPendingDraftsAria")}>
      <span className="rb-draft-bar-label tiny">{t("rbPendingDraftsCount", drafts.length)}</span>
      <div className="rb-draft-jump-list">
        {drafts.map((draft, index) => (
          <button
            key={draft.localId}
            type="button"
            className="rb-draft-jump-btn"
            disabled={disabled}
            aria-label={t("rbLocateSectionAria", draft.sectionHeading)}
            title={draft.quote ? `${draft.quote} — ${draft.body}` : draft.body}
            onClick={() => onLocateSection(draft.sectionId)}
          >
            <span className="rb-draft-jump-index">{index + 1}</span>
            <span className="rb-draft-jump-heading">{draft.sectionHeading}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
