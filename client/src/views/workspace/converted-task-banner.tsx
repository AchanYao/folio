import type { ManagedTaskSummaryDto } from "@shared/dto/workspace-controls";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";

/**
 * Displays a direct navigation banner on the free workspace sheet once a session
 * has been converted into a Folio task — covering both active managed tasks
 * (`managedOwner`) and closed/completed tasks such as a parent closed by `split`
 * (`boundTask`).
 */
export function ConvertedTaskBanner({
  managedOwner,
  boundTask,
  onOpenTask,
}: {
  managedOwner: ManagedTaskSummaryDto | null;
  boundTask: ManagedTaskSummaryDto | null;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const target = managedOwner ?? boundTask;
  if (!target) return null;
  const notice = managedOwner
    ? t("wsManagedAgentNotice", managedOwner.taskTitle)
    : t("wsConvertedTaskNotice", target.taskTitle);

  return (
    <div className="ws-managed-banner" role="status">
      <span>{notice}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => onOpenTask(target.taskId)}>
        {t("wsGoToTaskSheet")}
      </Button>
    </div>
  );
}
