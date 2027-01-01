import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  extDeckBandTitle: ["扩展信息", "Extensions"],
  extFaultCompactLabel: ["扩展异常", "Ext fault"],
  extFaultCompactTitle: ["扩展「{0}」渲染异常（已隔离），点击重试", "Extension \"{0}\" crashed (isolated). Click to retry."],
  extFaultIsolated: ["{0}（{1}）渲染异常并已隔离，主界面与对话流不受影响", "{0} ({1}) crashed and was isolated; the main shell and thread remain unaffected."],
  extFaultRetry: ["重试", "Retry"],
  extManageTitle: ["前端扩展 · 槽位与兼容", "Frontend extensions"],
  extManageFaultCount: ["{0} 异常", "{0} faults", "{0} fault"],
  extManageOverflowBadge: ["已溢出收纳", "Overflow"],
  extManageOverflowHint: ["顶栏槽位已满，来自 {0} 的扩展已自动收纳至此处与全局搜索", "Horizon cap reached; extension from {0} moved here and to command search."],
  extManageCommandBadge: ["命令面板", "Command"],
  extManageSuppressedBadge: ["已抑制", "Suppressed"],
  extManageRunAction: ["打开", "Run"],
  extManageRetryMount: ["重试挂载", "Retry"],
  extManageActiveSummary: ["当前已挂载 {0} 项槽位扩展，运行正常。", "{0} active slot extensions running normally.", "{0} active slot extension running normally."],
  extSuppressNativeFolio: ["与原生 Folio 任务/流程能力重叠，已自动去重抑制。", "Overlaps native Folio task/workflow features; suppressed automatically."],
  extSuppressNativeCanvas: ["与原生画布能力重叠，已自动去重抑制。", "Overlaps native Canvas features; suppressed automatically."],
  extSuppressUnsupportedKind: ["不受支持的旧客户端扩展声明类型，已忽略。", "Unsupported legacy client extension declaration kind; ignored."],
  extSuppressDuplicateId: ["重复的扩展 ID 声明，已忽略。", "Duplicate extension ID declaration; ignored."],
  extCommandSectionLabel: ["页面与扩展命令", "Commands & extensions"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "plugins": typeof catalog;
  }
}

export default catalog;
