import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  sideChatToggleOpen: ["副聊", "Side chat"],
  sideChatToggleClose: ["收起副聊", "Hide side chat"],
  sideChatTitle: ["副聊", "Side chat"],
  sideChatSubtitle: ["不污染主上下文", "Keeps main context clean"],
  sideChatClose: ["收起", "Close"],
  sideChatTargetLabel: ["副聊目标会话", "Side chat target session"],
  sideChatTargetPlaceholder: ["选择并行沟通目标…", "Choose a parallel session…"],
  sideChatGroupSameWorkspace: ["同工作区自由会话", "Same-workspace free sessions"],
  sideChatGroupSameProject: ["同项目活跃任务", "Same-project active tasks"],
  sideChatGroupOtherFree: ["其他在线 Paseo 自由会话", "Other live Paseo free sessions"],
  sideChatRouteFree: ["自由会话路由", "Free-session route"],
  sideChatRouteTask: ["受管任务路由", "Managed-task route"],
  sideChatNoApprovalHint: ["仅讨论 · 无审批入口", "Discussion only · no approvals"],
  sideChatEmptyTargets: ["暂无可用的并行目标会话（当前主会话已自动排除）", "No parallel targets available (current session is excluded)"],
  sideChatPickTargetHint: ["从上方选择一条同工作区自由会话、同项目活跃任务或在线顾问会话开始并行沟通。", "Select a free session or another active task above to chat in parallel."],
  sideChatLoading: ["正在加载副聊时间线…", "Loading side chat timeline…"],
  sideChatNoEntries: ["该会话暂无对话记录", "No messages in this session yet"],
  sideChatPlaceholder: ["向副聊发送消息（⌘/Ctrl+Enter 发送）…", "Message side chat (⌘/Ctrl+Enter to send)…"],
  sideChatSend: ["发送至副聊", "Send"],
  sideChatSending: ["发送中…", "Sending…"],
  sideChatBringToMain: ["带回主输入框", "Bring to main input"],
  sideChatBringToMainDisabled: ["当前主会话为只读，无法带回主输入框", "Main session is read-only"],
  sideChatBringHint: ["仅填入输入框，不自动发送", "Inserts into input only; never auto-sends"],
  sideChatSendToSideChat: ["发往副聊", "Send to side chat"],
  sideChatOwnedByTaskNotice: ["该会话已归属受管任务「{0}」，副聊已切换为只读。", "This session belongs to managed task \"{0}\". Side chat is now read-only."],
  sideChatGoToOwnerTask: ["前往所属任务", "Go to task"],
  sideChatReadOnlyNotice: ["当前目标会话为只读或暂不支持直接对话。", "This target session is read-only or not interactive."],
  sideChatTargetOffline: ["目标主机离线或对话流不可用，仅展示最近快照。", "Target host is offline or stream unavailable; showing snapshot."],
  sideChatLoadEarlier: ["加载更早消息", "Load earlier"],
  sideChatUnknownNotice: ["有未确认是否送达的副聊消息，请先核查状态。", "A side-chat message has unknown delivery status; check before sending again."],

  watchPinTogglePin: ["盯盘", "Watch pin"],
  watchPinToggleUnpin: ["已盯盘", "Pinned"],
  watchPinLimitReached: ["最多同时固定 2 条桌面盯盘任务，请先取消 1 条。", "Up to 2 desktop watch pins allowed; unpin one first."],
  watchPinStripLabel: ["后台盯盘任务", "Pinned background tasks"],
  watchPinRemoveAria: ["移除盯盘 {0}", "Unpin {0}"],
  watchPinOpenAria: ["跳转查看盯盘任务 {0}", "Open pinned task {0}"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "side-chat": typeof catalog;
  }
}

export default catalog;
