import type { FolioLanguage as Language } from "@shared/dto/common";
import { commonMessages } from "@/features/common/messages";
import { overviewMessages } from "@/features/overview/messages";
import { boardMessages } from "@/features/board/messages";
import { detailMessages } from "@/features/detail/messages";
import { workflowMessages } from "@/features/workflow/messages";
import { templateMessages } from "@/features/templates/messages";
import { promptTemplateMessages } from "@/features/prompt-templates/messages";
import { hostMessages } from "@/features/hosts/messages";
import { modelSwitchMessages } from "@/features/model-switch/messages";
import { settingsMessages } from "@/features/settings/messages";
import { setupMessages } from "@/features/setup/messages";
import { shareMessages } from "@/features/share/messages";
import { eventMessages } from "@/features/events/messages";
import { roleMessages } from "@/features/roles/messages";
import { scheduleMessages } from "@/features/schedules/messages";
import { insightsMessages } from "@/features/insights/messages";
import { appearanceMessages } from "@/features/shell/messages";
import { permissionMessages } from "@/features/permissions/messages";
import { workspaceControlMessages } from "@/features/workspace-controls/messages";
import { factoryCanvasMessages } from "@/features/factory-canvas/messages";
import { sideChatMessages } from "@/features/side-chat/messages";
import { workspaceToolsMessages } from "@/features/workspace-tools/messages";
import { voiceMessages } from "@/features/voice/messages";
import { pluginMessages } from "@/features/plugins/messages";
import { crystallizeMessages } from "@/features/crystallize/messages";
import { selfBootstrapMessages } from "@/features/self-bootstrap/messages";
import type { MessageEntry } from "@/lib/message-entry";

export type { FolioLanguage as Language } from "@shared/dto/common";
export type { MessageEntry } from "@/lib/message-entry";
export type LocalizedText = Readonly<Record<Language, string>>;
export type DisplayText = string | LocalizedText;

// Exact Folio suffix persisted by older versions; never use it as interface copy.
export const LEGACY_WORKSPACE_RESTORE_SUFFIX = "\n如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再重试本阶段。";

export const MESSAGE_CATALOGS = [
  commonMessages,
  overviewMessages,
  boardMessages,
  detailMessages,
  workflowMessages,
  templateMessages,
  promptTemplateMessages,
  hostMessages,
  modelSwitchMessages,
  settingsMessages,
  setupMessages,
  shareMessages,
  eventMessages,
  roleMessages,
  scheduleMessages,
  insightsMessages,
  appearanceMessages,
  permissionMessages,
  workspaceControlMessages,
  factoryCanvasMessages,
  sideChatMessages,
  workspaceToolsMessages,
  voiceMessages,
  pluginMessages,
  crystallizeMessages,
  selfBootstrapMessages,
] as const;

const messages = {
  ...commonMessages,
  ...overviewMessages,
  ...boardMessages,
  ...detailMessages,
  ...workflowMessages,
  ...templateMessages,
  ...promptTemplateMessages,
  ...hostMessages,
  ...modelSwitchMessages,
  ...settingsMessages,
  ...setupMessages,
  ...shareMessages,
  ...eventMessages,
  ...roleMessages,
  ...scheduleMessages,
  ...insightsMessages,
  ...appearanceMessages,
  ...permissionMessages,
  ...workspaceControlMessages,
  ...factoryCanvasMessages,
  ...sideChatMessages,
  ...workspaceToolsMessages,
  ...voiceMessages,
  ...pluginMessages,
  ...crystallizeMessages,
  ...selfBootstrapMessages,
} as const satisfies Record<string, MessageEntry>;

export type MessageKey = keyof typeof messages;

export function translate(language: Language, key: MessageKey, ...values: unknown[]): string {
  const [zhCN, en, enSingular, countIndex = 0] = messages[key];
  const pattern = language === "en" ? (values[countIndex] === 1 ? enSingular ?? en : en) : zhCN;
  return values.length ? pattern.replace(/\{(\d+)\}/g, (_, index: string) => String(values[Number(index)])) : pattern;
}

export function message(key: MessageKey, ...values: unknown[]): LocalizedText {
  return { "zh-CN": translate("zh-CN", key, ...values), en: translate("en", key, ...values) };
}

export function display(text: DisplayText, language: Language): string {
  return typeof text === "string" ? text : text[language];
}

export function wrapMessage(key: MessageKey, text: DisplayText): LocalizedText {
  return { "zh-CN": translate("zh-CN", key, display(text, "zh-CN")), en: translate("en", key, display(text, "en")) };
}
