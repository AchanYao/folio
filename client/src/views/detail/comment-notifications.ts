import type { CommentNotification } from "@shared/dto/collaboration";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";

const skipMessages = {
  no_agent: "commentNotifyNoAgent", endpoint_changed: "commentNotifyEndpoint", archiving: "commentNotifyArchiving",
  offline: "commentNotifyOffline", inspection_failed: "commentNotifyInspection", agent_missing: "commentNotifyMissing",
  archived: "commentNotifyArchived", permissions: "commentNotifyPermissions", agent_closed: "commentNotifyClosedAgent",
  agent_unknown: "commentNotifyUnknownAgent", agent_mismatch: "commentNotifyMismatch", task_closed: "commentNotifyClosedTask",
  target_changed: "commentNotifyTargetChanged", resume_pending: "commentNotifyResumePending",
  driver_unsupported: "commentNotifyDriverUnsupported",
} satisfies Record<Extract<CommentNotification, { status: "skipped" }>["reason"], MessageKey>;

export function notificationText(receipt: CommentNotification): DisplayText {
  const stage = `#${receipt.stagePosition + 1} ${receipt.stageName}`;
  switch (receipt.status) {
    case "pending": return message(receipt.phase === "checking" ? "commentNotifyChecking" : "commentNotifySending", stage);
    case "sent": return message("commentNotifySent", stage);
    case "unknown": return message("commentNotifyUnconfirmed", stage);
    case "failed": return message("commentNotifyRejected", stage);
    case "skipped": return message(skipMessages[receipt.reason], stage);
  }
}

export function notificationSummary(receipts: CommentNotification[]): DisplayText {
  return {
    "zh-CN": receipts.map((receipt) => display(notificationText(receipt), "zh-CN")).join("；"),
    en: receipts.map((receipt) => display(notificationText(receipt), "en")).join("; "),
  };
}
