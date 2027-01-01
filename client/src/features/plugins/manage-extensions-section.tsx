import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import { invokeExtensionAction, useExtensionSnapshot } from "./registry";
import { useExtensionRegistry } from "./slot-context";
import { useHorizonCap } from "./slot-hosts";
import type { SuppressedReason } from "./types";

const SUPPRESSED_REASON_KEYS: Record<SuppressedReason, MessageKey> = {
  native_folio_overlap: "extSuppressNativeFolio",
  native_canvas_overlap: "extSuppressNativeCanvas",
  unsupported_legacy_kind: "extSuppressUnsupportedKind",
  duplicate_id: "extSuppressDuplicateId",
};

export function ManageExtensionsSection({ onClose }: { onClose: () => void }) {
  const t = useTranslator();
  const registry = useExtensionRegistry();
  const snapshot = useExtensionSnapshot(registry);
  const cap = useHorizonCap(snapshot.slots["horizon.status"].length > 1);

  const horizonOverflow = snapshot.slots["horizon.status"].slice(cap);
  const activeCount = snapshot.slots["horizon.status"].length
    + snapshot.slots["deck.band"].length
    + snapshot.slots["thread.inlineCard"].length
    + snapshot.slots["sheet.reviewOverlay"].length
    + snapshot.slots["selection.action"].length;
  const totalVisible = activeCount
    + snapshot.commands.length
    + snapshot.suppressed.length
    + snapshot.faults.length;

  if (totalVisible === 0) return null;

  return (
    <div className="manage-ext-section" data-slot-id="manage.extensions">
      <div className="manage-ext-head">
        <span className="pop-section-label">{t("extManageTitle")}</span>
        {snapshot.faults.length > 0 ? (
          <Badge tone="danger">{t("extManageFaultCount", snapshot.faults.length)}</Badge>
        ) : null}
      </div>

      <div className="manage-ext-list">
        {horizonOverflow.map((item) => (
          <div key={`ov:${item.id}`} className="manage-ext-row">
            <div className="manage-ext-row-head">
              <strong className="manage-ext-name truncate">{item.label}</strong>
              <Badge tone="neutral">{t("extManageOverflowBadge")}</Badge>
            </div>
            <p className="manage-ext-note">{t("extManageOverflowHint", item.pluginId)}</p>
            {item.onClick ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="manage-ext-action"
                onClick={() => {
                  onClose();
                  invokeExtensionAction(
                    registry,
                    { pluginId: item.pluginId, itemId: item.id, slot: "horizon.status" },
                    item.onClick!,
                  );
                }}
              >
                {t("extManageRunAction")}
              </Button>
            ) : null}
          </div>
        ))}

        {snapshot.commands.map((cmd) => (
          <div key={`cmd:${cmd.id}`} className="manage-ext-row">
            <div className="manage-ext-row-head">
              <strong className="manage-ext-name truncate">{cmd.label}</strong>
              <Badge tone="neutral">{t("extManageCommandBadge")}</Badge>
            </div>
            {cmd.description ? <p className="manage-ext-note">{cmd.description}</p> : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="manage-ext-action"
              onClick={() => {
                onClose();
                invokeExtensionAction(
                  registry,
                  { pluginId: cmd.pluginId, itemId: cmd.id, slot: "command" },
                  cmd.onRun,
                );
              }}
            >
              {t("extManageRunAction")}
            </Button>
          </div>
        ))}

        {snapshot.suppressed.map((rec) => (
          <div key={`sup:${rec.pluginId}:${rec.id}:${rec.reason}`} className="manage-ext-row">
            <div className="manage-ext-row-head">
              <strong className="manage-ext-name truncate">{rec.pluginId} · {rec.id}</strong>
              <Badge tone="warning">{t("extManageSuppressedBadge")}</Badge>
            </div>
            <p className="manage-ext-note">{t(SUPPRESSED_REASON_KEYS[rec.reason])}</p>
          </div>
        ))}

        {snapshot.faults.map((fault) => (
          <div key={`flt:${fault.key}`} className="manage-ext-row manage-ext-row-fault">
            <div className="manage-ext-row-head">
              <strong className="manage-ext-name truncate">{fault.pluginId} · {fault.slot}</strong>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="manage-ext-retry"
                onClick={() => registry.clearFault(fault.key)}
              >
                {t("extManageRetryMount")}
              </Button>
            </div>
            <p className="manage-ext-note">{fault.message}</p>
          </div>
        ))}

        {horizonOverflow.length === 0
          && snapshot.commands.length === 0
          && snapshot.suppressed.length === 0
          && snapshot.faults.length === 0 ? (
            <p className="manage-ext-note">{t("extManageActiveSummary", activeCount)}</p>
          ) : null}
      </div>
    </div>
  );
}
