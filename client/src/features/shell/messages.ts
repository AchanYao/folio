import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  appearance: ["外观", "Appearance"],
  appearanceStyle: ["视觉风格", "Visual style"],
  appearanceMode: ["昼夜模式", "Light and dark mode"],
  appearanceAtelier: ["案头暖纸", "Atelier Paper"],
  appearanceInstrument: ["精密石铝", "Instrument"],
  appearanceForest: ["青墨林影", "Forest Ink"],
  appearanceMono: ["建筑灰阶", "Monochrome"],
  appearanceClassic: ["经典靛蓝", "Classic Indigo"],
  appearanceAtelierHint: ["暖纸底色与朱墨", "Warm paper and cinnabar"],
  appearanceInstrumentHint: ["冷石铝与紧凑几何", "Chalk aluminum and precise edges"],
  appearanceForestHint: ["低眩光青墨与林影", "Low-glare ink and sage"],
  appearanceMonoHint: ["灰阶界面，色相只用于状态", "Gray surfaces, color reserved for status"],
  appearanceClassicHint: ["纯白冷灰与旧版靛蓝", "Crisp white, cool slate, classic indigo"],
  appearanceLight: ["浅色", "Light"],
  appearanceDark: ["深色", "Dark"],
  appearanceAuto: ["自动夜间", "Automatic night"],
  appearanceDone: ["完成", "Done"],
  sheetLensLabel: ["视图模式", "View mode"],
  sheetLensChat: ["仅对话", "Chat only"],
  sheetLensHybrid: ["对话+流程", "Chat + Flow"],
  sheetLensWorkflow: ["任务流程", "Workflow"],
  sheetLensChatDesc: ["纯净 Paseo 对话流与连续工具折叠，隐藏流程噪点", "Clean Paseo chat stream with folded tool calls, hiding workflow noise"],
  sheetLensHybridDesc: ["以对话为主流，穿插阶段分隔、审校卡与任务评论", "Chat-first timeline interleaved with stage folds, briefs, and task comments"],
  sheetLensWorkflowDesc: ["聚焦阶段交付摘要、审校简报、验收清单与跨阶段评论", "Focus on stage deliveries, review briefs, acceptance checks, and comments"],
  sheetLensTrigger: ["切换视图模式：{0}", "Switch view mode: {0}"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "shell": typeof catalog;
  }
}

export default catalog;
