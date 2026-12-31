import { ArchiveRestore } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";

export function ArchivedAgentBanner({
  supportsNativeUnarchive,
  restoring,
  error,
  onRestore,
}: {
  supportsNativeUnarchive: boolean;
  restoring: boolean;
  error: DisplayText | null;
  onRestore: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();

  return (
    <div className="ws-archived-banner" role="status">
      <div className="ws-archived-banner-main">
        <div className="ws-archived-banner-copy">
          <ArchiveRestore size={15} aria-hidden="true" />
          <strong>{t("wsArchivedBannerTitle")}</strong>
        </div>
        <Button type="button" size="sm" disabled={restoring} onClick={onRestore}>
          {restoring ? t("wsRestoringAgent") : t("wsRestoreAgentCta")}
        </Button>
      </div>
      {!supportsNativeUnarchive ? (
        <p className="meta ws-archived-legacy">{t("wsArchivedLegacyNotice")}</p>
      ) : null}
      {error ? (
        <p className="ws-archived-error" role="alert">{display(error, language)}</p>
      ) : null}
    </div>
  );
}

export function ArchivedReadOnlyFooter() {
  const t = useTranslator();
  return (
    <div className="ws-readonly-footer" role="status">
      <span className="meta">{t("wsArchivedReadOnlyFooter")}</span>
      <Badge tone="neutral">{t("wsReadOnlyChip")}</Badge>
    </div>
  );
}

export function ManagedReadOnlyFooter() {
  const t = useTranslator();
  return (
    <div className="ws-readonly-footer" role="status">
      <span className="meta">{t("wsManagedReadOnlyFooter")}</span>
      <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge>
    </div>
  );
}
