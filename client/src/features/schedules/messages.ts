import { messageCatalog } from "@/lib/message-entry";

export const scheduleMessages = messageCatalog({
  scheduleSaved: ["定时任务已保存", "Schedule saved"],
  schedulePaused: ["已暂停。", "Schedule paused."],
  scheduleResumed: ["已恢复。", "Schedule resumed."],
  scheduleDeleted: ["已删除。", "Schedule deleted."],
  scheduleRunTriggered: ["已触发立即运行。", "Run triggered."],
});
