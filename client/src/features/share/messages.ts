import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  shareOpen: ["分享阶段进展", "Share stage progress"],
  shareCreate: ["生成链接", "Create link"],
  shareRevoke: ["作废", "Revoke"],
  shareCopy: ["复制链接", "Copy link"],
  shareUnavailable: ["这条分享链接不可用。", "This share link is unavailable."],
  shareRefresh: ["刷新", "Refresh"],
  shareReadonly: ["只读", "Read-only"],
  shareExpires: ["有效期至 {0}", "Available until {0}"],
  shareIncludeComments: ["附带评论", "Include comments"],
  shareIncludeWorkflow: ["附带流程", "Include workflow"],
  shareExpiry: ["有效期", "Expiry"],
  sharePreset1h: ["1 小时", "1 hour"],
  sharePreset1d: ["1 天", "1 day"],
  sharePreset7d: ["7 天", "7 days"],
  sharePreset30d: ["30 天", "30 days"],
  sharePresetCustom: ["自定义到期时间", "Custom expiry"],
  shareCustomExpiry: ["到期时间", "Expiry time"],
  shareLinksHeading: ["已有链接", "Existing links"],
  shareNoLinks: ["还没有分享链接。", "No share links yet."],
  shareStatusActive: ["有效", "Active"],
  shareStatusExpired: ["已到期", "Expired"],
  shareStatusRevoked: ["已作废", "Revoked"],
  shareCreated: ["创建于 {0}", "Created {0}"],
  shareShownOnce: ["完整链接只显示这一次。离开后无法再查看。", "This full link is shown only once. It cannot be shown again."],
  shareRawWarning: ["评论、交付摘要和阶段指示会按原文展示，不会自动打码。", "Comments, delivery summaries, and stage instructions are shown as written and are not redacted."],
  shareLoopbackReach: ["这条链接使用 {0}。该地址只有这台机器能打开。", "This link uses {0}. Only this machine can open that address."],
  shareRemoteReach: ["这条链接使用 {0}。对方必须能访问这个地址。", "This link uses {0}. The recipient must be able to reach that address."],
  shareNoStages: ["这张任务还没有阶段。", "This task has no stages yet."],
  shareDelivery: ["交付摘要", "Delivery summary"],
  shareAttempt: ["第 {0} 次", "Attempt {0}"],
  sharePrompt: ["阶段指示", "Stage instructions"],
  shareLoading: ["正在读取阶段进展…", "Loading stage progress…"],
  shareComments: ["评论", "Comments"],
  shareNoComments: ["还没有评论。", "No comments yet."],
  shareAutoAdvance: ["完成后自动进入下一步", "Advances automatically"],
  shareManualAdvance: ["需要人确认后才进入下一步", "Waits for a person"],
  shareLandingTitle: ["只读分享链接", "Read-only share link"],
  shareLandingBody: ["打开分享链接时需要带上完整的 #令牌。完整链接只在创建或复制时显示；任务负责人可在任务详情中重新创建分享链接。", "A share link must include its full #token. The full link is shown only when created or copied; a task owner can create a new link from the task detail page."],
  shareLandingBack: ["返回台面", "Back to deck"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "share": typeof catalog;
  }
}

export default catalog;
