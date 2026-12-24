import type {
  ReviewBriefDecisionChoiceDto,
  ReviewBriefDecisionDto,
} from "@shared/dto/review-brief";
import { Badge } from "@/components/ui/badge";
import { useTranslator } from "@/lib/language";

export type LocalChoiceMap = Record<string, { optionId: string; note: string }>;

type Props = {
  decisions: ReviewBriefDecisionDto[];
  recordedChoices: ReviewBriefDecisionChoiceDto[];
  localChoices: LocalChoiceMap;
  readOnly: boolean;
  disabled?: boolean;
  missingIds: string[];
  missingAlertId: string;
  onSelectOption: (decisionId: string, optionId: string) => void;
  onChangeNote: (decisionId: string, note: string) => void;
};

export function ReviewBriefDecisions({
  decisions,
  recordedChoices,
  localChoices,
  readOnly,
  disabled = false,
  missingIds,
  missingAlertId,
  onSelectOption,
  onChangeNote,
}: Props) {
  const t = useTranslator();
  if (decisions.length === 0) return null;

  const recordedById = new Map(recordedChoices.map((choice) => [choice.decisionId, choice]));
  const selectedCount = readOnly
    ? decisions.filter((decision) => recordedById.has(decision.id)).length
    : decisions.filter((decision) => Boolean(localChoices[decision.id]?.optionId)).length;
  const missingSet = new Set(missingIds);
  const missingLabels = decisions
    .filter((decision) => missingSet.has(decision.id))
    .map((decision) => decision.id.toUpperCase());

  return (
    <section className="rb-decisions" aria-label={t("rbDecisionsHeading")}>
      <div className="rb-decisions-head">
        <h4 className="rb-decisions-title">{t("rbDecisionsHeading")}</h4>
        {missingLabels.length > 0 && !readOnly ? (
          <span id={missingAlertId} role="alert" className="rb-decisions-counter" data-state="missing">
            {t("rbDecisionsMissingSummary", selectedCount, decisions.length, missingLabels.join(t("inboxBlockSeparator")))}
          </span>
        ) : (
          <span className="rb-decisions-counter" data-state={selectedCount === decisions.length ? "complete" : "partial"}>
            {selectedCount === decisions.length
              ? t("rbDecisionsAllSelected", selectedCount, decisions.length)
              : t("rbDecisionsSelectedCount", selectedCount, decisions.length)}
          </span>
        )}
      </div>

      <div className="rb-decision-list">
        {decisions.map((decision) => {
          const recorded = recordedById.get(decision.id);
          const local = localChoices[decision.id];
          const chosenOptionId = readOnly ? (recorded?.optionId ?? "") : (local?.optionId ?? "");
          const chosenNote = readOnly ? (recorded?.note ?? "") : (local?.note ?? "");
          const isMissing = !readOnly && missingSet.has(decision.id);

          return (
            <div
              key={decision.id}
              className="rb-decision-item"
              data-missing={isMissing ? "true" : undefined}
            >
              <div className="rb-decision-prompt-row">
                <code className="mono rb-decision-id">{decision.id.toUpperCase()}</code>
                <span className="rb-decision-prompt break">{decision.prompt}</span>
              </div>
              {decision.context ? <p className="rb-decision-context break">{decision.context}</p> : null}
              {isMissing ? <p className="rb-decision-missing-hint" role="alert">{t("rbDecisionMissingInline")}</p> : null}

              <div className="rb-option-grid" role="radiogroup" aria-label={decision.prompt}>
                {decision.options.map((option) => {
                  const selected = chosenOptionId === option.id;
                  return (
                    <div
                      key={option.id}
                      className="rb-option-card"
                      data-selected={selected ? "true" : undefined}
                      data-readonly={readOnly ? "true" : undefined}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={readOnly || disabled}
                        className="rb-option-trigger"
                        onClick={() => {
                          if (!readOnly && !disabled) onSelectOption(decision.id, option.id);
                        }}
                      >
                        <span className="rb-option-head">
                          <span className="rb-option-radio" aria-hidden="true" data-checked={selected ? "true" : undefined} />
                          <span className="rb-option-label break">{option.label}</span>
                          {option.recommended ? (
                            <Badge tone="primary" className="rb-option-rec">{t("rbOptionRecommended")}</Badge>
                          ) : null}
                        </span>
                        {option.description ? (
                          <span className="rb-option-desc break">{option.description}</span>
                        ) : null}
                        {option.pros.length > 0 || option.cons.length > 0 ? (
                          <span className="rb-option-points" role="list">
                            {option.pros.map((pro, idx) => (
                              <span key={`p-${idx}`} className="rb-option-pro break" role="listitem">
                                <span className="rb-point-sign" aria-hidden="true">+</span>
                                <span>{pro}</span>
                              </span>
                            ))}
                            {option.cons.map((con, idx) => (
                              <span key={`c-${idx}`} className="rb-option-con break" role="listitem">
                                <span className="rb-point-sign" aria-hidden="true">−</span>
                                <span>{con}</span>
                              </span>
                            ))}
                          </span>
                        ) : null}
                      </button>

                      {selected && !readOnly ? (
                        <div className="rb-option-note-wrap">
                          <input
                            type="text"
                            className="rb-option-note-input"
                            value={chosenNote}
                            maxLength={1000}
                            disabled={disabled}
                            aria-label={t("rbOptionNoteAria", option.label)}
                            placeholder={t("rbOptionNotePlaceholder")}
                            onChange={(event) => onChangeNote(decision.id, event.target.value)}
                          />
                        </div>
                      ) : null}

                      {selected && readOnly && chosenNote ? (
                        <div className="rb-option-note-readonly break">{chosenNote}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
