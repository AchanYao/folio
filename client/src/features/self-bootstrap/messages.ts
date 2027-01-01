import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  bootstrapMenuAction: ["改本页 · 自举浮笺", "Improve this page"],
  bootstrapCommandLabel: ["改本页（打开自举浮笺）", "Improve this page (self-bootstrap slip)"],
  bootstrapShortcutLabel: ["打开「改本页」自举浮笺", "Toggle Improve-this-page slip"],
  bootstrapSlipTitle: ["改本页 · 自举浮笺", "Improve this page"],
  bootstrapContextPath: ["路径（已剥离 query/hash）", "Path (query/hash stripped)"],
  bootstrapContextAppearance: ["外观与视口", "Appearance & viewport"],
  bootstrapContextTarget: ["锚定区块", "Anchored block"],
  bootstrapPrivacyShield: ["白名单模式：绝不采集正文、表单值、口令、Cookie 或令牌", "Whitelist only: never collects text, form values, passwords, cookies, or tokens"],
  bootstrapNoteLabel: ["改进说明", "Improvement note"],
  bootstrapNotePlaceholder: ["描述当前页面需要改进的问题或交互细节…", "Describe what should be improved on this page…"],
  bootstrapNoteRequired: ["请先填写改进说明", "Please enter an improvement note"],
  bootstrapTargetProject: ["目标项目", "Target project"],
  bootstrapNoActiveProject: ["暂无可用项目", "No active project"],
  bootstrapProjectDefaultOption: ["{0}（智能匹配）", "{0} (default)"],
  bootstrapStartAfterCreate: ["创建并启动", "Start immediately"],
  bootstrapPickElement: ["拾取区块", "Pick block"],
  bootstrapRepickElement: ["重选区块", "Re-pick"],
  bootstrapClearTarget: ["清除", "Clear"],
  bootstrapSubmit: ["创建改进任务", "Create task"],
  bootstrapSubmitting: ["正在创建…", "Creating…"],
  bootstrapTaskCreated: ["已创建页面改进任务", "Improvement task created"],
  bootstrapOpenTask: ["查看任务", "View task"],
  bootstrapPickerPrompt: ["点击页面任意区块以记录结构路径（按 Esc 取消）", "Click any block to record its structural path (Esc to cancel)"],
  bootstrapPickerSensitiveBlocked: ["已拒绝采集敏感输入或受保护区域", "Skipped sensitive input or protected region"],
  bootstrapDefaultTitle: ["改进页面 {0}", "Improve page {0}"],
  bootstrapDescSection: ["运行时白名单页面上下文", "Runtime whitelisted page context"],
  bootstrapDescPath: ["页面路径", "Pathname"],
  bootstrapDescView: ["视图", "View"],
  bootstrapDescAppearance: ["风格与主题", "Style & theme"],
  bootstrapDescLanguage: ["界面语言", "Language"],
  bootstrapDescViewport: ["视口", "Viewport"],
  bootstrapDescTargetPath: ["区块结构路径", "Structural path"],
  bootstrapDescTargetRole: ["ARIA 角色", "ARIA role"],
  bootstrapDescTargetAttrs: ["白名单属性", "Whitelisted attributes"],
  bootstrapDescTargetRect: ["区块几何", "Bounds"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "self-bootstrap": typeof catalog;
  }
}

export default catalog;
