import type {
  ResourcePoolRelease,
  ResourcePoolScope,
  ResourceResumeDto,
  SlotWaitDto,
  StageResourceReadoutDto,
} from "@shared/resource-pools";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";

const SCOPE_LABEL: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeHost",
  global: "resourcePoolScopeGlobal",
  per_project: "resourcePoolScopePerProject",
  project: "resourcePoolScopeProject",
  workflow: "resourcePoolScopeWorkflow",
};

function releaseLabelKey(release: ResourcePoolRelease): MessageKey {
  return release === "stage" ? "resourcePoolReleaseStage" : "resourcePoolReleaseRun";
}

export function SlotWaitCard({
  slotWait,
  resourceResume,
  currentStageResources,
}: {
  slotWait: SlotWaitDto | null;
  resourceResume: ResourceResumeDto | null;
  currentStageResources: StageResourceReadoutDto | null;
}) {
  const t = useTranslator();
  const isUnknown = resourceResume?.phase === "unknown";

  if (!slotWait && !isUnknown) return null;

  const heldRows = slotWait
    ? slotWait.held.map((item) => ({
      key: `${item.poolId}:${item.partitionId ?? ""}`,
      name: item.name,
      held: item.held ?? item.used,
      release: item.release,
    }))
    : (currentStageResources?.items ?? [])
      .filter((item) => item.held > 0)
      .map((item) => ({
        key: `${item.poolId}:${item.partitionId ?? ""}`,
        name: item.name,
        held: item.held,
        release: item.release,
      }));

  const missingRows = slotWait?.missing ?? [];
  if (heldRows.length === 0 && missingRows.length === 0) return null;

  const isResume = slotWait?.mode === "resume";
  const regionLabel = isUnknown && !slotWait
    ? t("resourceResumeUnknownLabel")
    : t(isResume ? "slotWaitModeResume" : "slotWaitModeStart");

  return (
    <div className="slot-wait-card" data-mode={slotWait?.mode ?? "unknown"} role="region" aria-label={regionLabel}>
      {heldRows.length > 0 ? (
        <div className="slot-wait-group">
          <div className="slot-wait-heading">{t("slotWaitHeldHeading")}</div>
          <ul className="slot-wait-list">
            {heldRows.map((item) => (
              <li key={item.key} className="slot-wait-item">
                <span className="slot-wait-name break">{item.name}</span>
                <span className="slot-wait-meta tabular-nums">
                  {t("slotWaitHeldPoints", item.held, t(releaseLabelKey(item.release)))}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {missingRows.length > 0 ? (
        <div className="slot-wait-group">
          <div className="slot-wait-heading">
            {t(isResume ? "slotWaitMissingResumeHeading" : "slotWaitMissingStartHeading")}
          </div>
          <ul className="slot-wait-list">
            {missingRows.map((item) => {
              const scopeText = t(SCOPE_LABEL[item.scope]);
              const shortfall = Math.max(1, item.required - item.remaining);
              return (
                <li key={`${item.poolId}:${item.partitionId ?? ""}`} className="slot-wait-missing-item">
                  <div className="slot-wait-item-top">
                    <span className="slot-wait-name break">{item.name}</span>
                    <span className="slot-wait-need tabular-nums">
                      {t("slotWaitNeedLeft", item.required, item.remaining)}
                    </span>
                  </div>
                  <span className="slot-wait-sub tabular-nums">
                    {item.cause === "capacity"
                      ? t("slotWaitShortfallDetail", shortfall, scopeText)
                      : t("slotWaitOrderDetail", scopeText)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {slotWait ? (
        <p className="slot-wait-footer">
          {t(isResume ? "slotWaitFooterResume" : "slotWaitFooterStart")}
        </p>
      ) : null}
    </div>
  );
}
