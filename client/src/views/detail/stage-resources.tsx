import type { TaskStageDto } from "@shared/dto/workflow";
import {
  DEFAULT_HOST_WEIGHT,
  type ResourcePoolScope,
  type StageResourceReadoutDto,
} from "@shared/resource-pools";
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";

const SCOPE_LABEL: Record<ResourcePoolScope, MessageKey> = {
  host: "resourcePoolScopeHost",
  global: "resourcePoolScopeGlobal",
  per_project: "resourcePoolScopePerProject",
  project: "resourcePoolScopeProject",
  workflow: "resourcePoolScopeWorkflow",
};

export function StageResourcesPanel({
  stage,
  readout,
  defaultOpen = false,
}: {
  stage: TaskStageDto;
  readout?: StageResourceReadoutDto;
  defaultOpen?: boolean;
}) {
  const t = useTranslator();
  if (stage.kind !== "agent") return null;

  const weight = readout?.hostWeight ?? stage.hostWeight ?? DEFAULT_HOST_WEIGHT;
  const hostName = readout?.hostName ?? null;
  const items = readout?.items ?? [];
  const metaText = hostName
    ? t("stageResourcesMetaHost", weight, hostName)
    : t("stageResourcesMetaWeightOnly", weight);

  return (
    <Disclosure
      className="stage-resources-disclosure"
      defaultOpen={defaultOpen}
      summary={t("stageResourcesTitle")}
      meta={metaText}
    >
      {items.length === 0 ? (
        <p className="tiny">
          {hostName && readout && !readout.hostPoolConfigured
            ? t("stageResourcesHostUnconfigured", hostName, weight)
            : t("stageResourcesEmpty")}
        </p>
      ) : (
        <div className="stage-resources-table-wrap">
          <table className="stage-resources-table">
            <thead>
              <tr>
                <th>{t("stageResourcesColPool")}</th>
                <th className="sr-col-num">{t("stageResourcesColRequired")}</th>
                <th className="sr-col-num">{t("stageResourcesColHeld")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={`${item.poolId}:${item.partitionId ?? ""}`}>
                  <td>
                    <div className="sr-pool-name">
                      <span className="break">{item.name}</span>
                      {item.source === "auto" ? <Badge tone="neutral">{t("stageResourcesSourceAuto")}</Badge> : null}
                    </div>
                    <div className="tiny">
                      {t(SCOPE_LABEL[item.scope])} · {item.release === "stage" ? t("resourcePoolReleaseStage") : t("resourcePoolReleaseRun")}
                    </div>
                  </td>
                  <td className="sr-col-num tabular-nums">{t("stageResourcesPoints", item.required)}</td>
                  <td className="sr-col-num tabular-nums">{t("stageResourcesPoints", item.held)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {hostName && readout && !readout.hostPoolConfigured && weight > 0 ? (
            <p className="tiny">{t("stageResourcesHostUnconfigured", hostName, weight)}</p>
          ) : null}
        </div>
      )}
    </Disclosure>
  );
}
