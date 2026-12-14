import { messageCatalog } from "@/lib/message-entry";

export const eventMessages = messageCatalog({
  eventSourceSaved: ["事件源已保存", "Event source saved"],
  eventSourceDeleted: ["事件源已删除", "Event source deleted"],
  eventDeliveryResult: ["投递结果：{0}", "Delivery result: {0}"],
  eventDeliveryResultWithTask: ["投递结果：{0} · 任务 {1}", "Delivery result: {0} · Task {1}"],
});
