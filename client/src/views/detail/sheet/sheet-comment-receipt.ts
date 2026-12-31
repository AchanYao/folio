import type { CommentNotification } from "@shared/dto/collaboration";
import { chatDeliveryKey, parseStageChatMessageRunId } from "@shared/dto/stage-chat";
import { message, type DisplayText } from "@/lib/messages";
import type { SheetTimelineController } from "./sheet-types";

export function sheetReceiptLabel(controller: SheetTimelineController, commentId: string, receipt: CommentNotification): DisplayText | null {
  if (!receipt.delivery || !parseStageChatMessageRunId(receipt.delivery.messageId)
    || receipt.status === "failed" || receipt.status === "skipped") return null;
  const proof = controller.reconciledReceipts?.get(chatDeliveryKey(receipt.delivery));
  if (controller.pairedCommentIds.has(commentId)) return message("sheetReceiptInTimeline");
  if (proof === "confirmed_timeline") return message("sheetReconcileTimeline");
  if (proof === "confirmed_queued") return message("sheetReconcileQueued");
  return receipt.status === "sent" ? message("sheetReceiptAccepted") : null;
}
