import { Badge } from "@/components/ui/badge";
import type { BacklogProjectGroupEntry } from "@/lib/backlog-lane";
import { useTranslator } from "@/lib/language";

export function BacklogGroupCard({
  entry,
  onOpen,
}: {
  entry: BacklogProjectGroupEntry;
  onOpen: (projectId: string) => void;
}) {
  const t = useTranslator();
  const countLabel = t("backlogGroupCount", entry.count);
  const foot = entry.waitingCount > 0
    ? t("backlogGroupWaiting", entry.waitingCount)
    : t("backlogGroupViewList");
  const title = entry.leadTask.title;
  return (
    <button
      type="button"
      className="backlog-group-card"
      data-project-id={entry.projectId}
      aria-label={`${entry.projectName} · ${countLabel} · ${title} · ${foot}`}
      onClick={() => onOpen(entry.projectId)}
    >
      <span className="backlog-group-top">
        <span className="tiny backlog-group-project" title={entry.projectName}>{entry.projectName}</span>
        <Badge tone="neutral" className="backlog-group-count">{countLabel}</Badge>
      </span>
      <span className="backlog-group-title" title={title}>{title}</span>
      <span className="tiny backlog-group-foot">{foot}</span>
    </button>
  );
}
