import { messageCatalog } from "@/lib/message-entry";

export const eventMessages = messageCatalog({
  eventSourceSaved: ["事件源已保存", "Event source saved"],
  eventSourceDeleted: ["事件源已删除", "Event source deleted"],
  eventDeliveryResult: ["投递结果：{0}", "Delivery result: {0}"],
  eventDeliveryResultWithTask: ["投递结果：{0} · 任务 {1}", "Delivery result: {0} · Task {1}"],
  eventDryRun: ["试运行", "Dry run"],
  eventDryRunWorking: ["试运行中…", "Dry run…"],
  eventDryRunClean: ["试运行没有创建任务、评论、链接或事件，也没有启动代理。", "The dry run created no task, comment, link, or event, and started no agent."],
  eventRunSummary: ["运行摘要", "Run summary"],
});
