import type { TaskDto } from "@shared/dto/task";
import { workflowLabel } from "@/lib/labels";
import { display, message, translate, type DisplayText } from "@/lib/messages";
import type { BoardArchiveResult } from "./use-free-session-archive";

const TEMPLATE_START_CODES: Record<string, true> = { no_template: true, bad_template: true, empty_template: true };

export type BoardStartResult =
  | { ok: true; task: TaskDto }
  | { ok: false; status: number; code: string; message: DisplayText; refreshFailed?: boolean };

export type StartNotice = {
  tone: "ok" | "warn" | "bad";
  text: DisplayText;
  taskId?: string;
  action?: "template" | "details";
  refreshFailed?: boolean;
  retry?: "connections";
};

export function noticeFor(result: BoardStartResult, taskId: string): StartNotice | null {
  if (!result.ok) {
    if (result.status === 401 || result.code === "duplicate") return null;
    const template = result.code in TEMPLATE_START_CODES;
    const text = result.refreshFailed
      ? {
        "zh-CN": `${display(result.message, "zh-CN")} ${translate("zh-CN", "boardStartRefreshFailed")}`,
        en: `${display(result.message, "en")} ${translate("en", "boardStartRefreshFailed")}`,
      }
      : result.message;
    return { tone: "bad", text, taskId: template ? taskId : undefined, action: template ? "template" : undefined, refreshFailed: result.refreshFailed };
  }
  const task = result.task;
  switch (task.workflowState) {
    case "running":
    case "awaiting_delivery":
      return { tone: "ok", text: message("boardStartRunning") };
    case "waiting_timer":
      return { tone: "ok", text: message("boardStartWaitingTimer") };
    case "waiting_human":
      return { tone: "ok", text: message("boardStartWaitingHuman") };
    case "waiting_dependencies":
      return { tone: "warn", text: message("boardStartWaitingDependencies") };
    case "waiting_slot":
      return { tone: "warn", text: message("boardStartWaitingSlot") };
    case "blocked":
      return { tone: "bad", text: message("boardStartBlocked"), taskId, action: "details" };
    case "failed":
      return { tone: "bad", text: message("boardStartFailed"), taskId, action: "details" };
    case "completed":
      return { tone: "ok", text: message("boardStartCompleted") };
    default:
      return {
        tone: "warn",
        text: {
          "zh-CN": translate("zh-CN", "boardStartUpdated", workflowLabel(task.workflowState, "zh-CN")),
          en: translate("en", "boardStartUpdated", workflowLabel(task.workflowState, "en")),
        },
      };
  }
}

export function archiveNoticeFor(result: BoardArchiveResult, title: string): StartNotice | null {
  if (!result.ok) {
    if (result.status === 401) return null;
    const text = result.refreshFailed
      ? {
        "zh-CN": `${display(result.message, "zh-CN")} ${translate("zh-CN", "boardStartRefreshFailed")}`,
        en: `${display(result.message, "en")} ${translate("en", "boardStartRefreshFailed")}`,
      }
      : result.message;
    return { tone: "bad", text, refreshFailed: result.refreshFailed, retry: result.refreshFailed ? "connections" : undefined };
  }
  return { tone: "ok", text: message(result.alreadyArchived ? "freeSessionArchivedAlready" : "freeSessionArchived", title) };
}
