/// <reference types="vite/client" />
import type { FolioLanguage as Language } from "@shared/dto/common";
import {
  collectMessageCatalogs,
  type MessageCatalog,
  type MessageCatalogRegistry,
} from "@/lib/message-entry";

export type { FolioLanguage as Language } from "@shared/dto/common";
export type { MessageEntry } from "@/lib/message-entry";
export type LocalizedText = Readonly<Record<Language, string>>;
export type DisplayText = string | LocalizedText;

// Exact Folio suffix persisted by older versions; never use it as interface copy.
export const LEGACY_WORKSPACE_RESTORE_SUFFIX = "\n如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再重试本阶段。";

const modules = import.meta.glob<MessageCatalog>("../features/*/messages.ts", {
  eager: true,
  import: "default",
});

const collected = collectMessageCatalogs(modules);

export const MESSAGE_CATALOGS_BY_DOMAIN = collected.byDomain;
export const MESSAGE_CATALOGS = collected.catalogs;

const messages = collected.messages;

type ValidateCatalogRegistry<R extends { readonly [D in keyof R]: MessageCatalog }> = {
  [D in keyof R]: keyof R[D] & string;
}[keyof R];

export type MessageKey = ValidateCatalogRegistry<MessageCatalogRegistry>;

export function translate(language: Language, key: MessageKey, ...values: unknown[]): string {
  const entry = messages.get(key);
  if (!entry) {
    throw new Error(`Unknown message key: ${String(key)}`);
  }
  const [zhCN, en, enSingular, countIndex = 0] = entry;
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
