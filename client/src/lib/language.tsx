import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import { translate, type Language, type MessageKey } from "./messages";

export const LANGUAGE_STORAGE_KEY = "folio.interface-language";

function initialLanguage(): Language {
  try {
    const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch { /* Storage is optional. */ }
  const preferences = navigator.languages.length ? navigator.languages : [navigator.language];
  for (const preference of preferences) {
    const primary = preference.split("-", 1)[0].toLowerCase();
    if (primary === "zh") return "zh-CN";
    if (primary === "en") return "en";
  }
  return "en";
}

const LanguageContext = createContext<{ language: Language; choose: (language: Language) => void } | null>(null);
const ManagementLanguageContext = createContext<Language | undefined>(undefined);

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState(initialLanguage);
  useLayoutEffect(() => {
    document.documentElement.lang = language;
    api.language = language;
  }, [language]);

  function choose(next: Language) {
    setLanguage(next);
    try { localStorage.setItem(LANGUAGE_STORAGE_KEY, next); } catch { /* Keep this page usable. */ }
  }

  return <LanguageContext.Provider value={{ language, choose }}>{children}</LanguageContext.Provider>;
}

export function useLanguage() {
  return useContext(LanguageContext)?.language ?? "zh-CN";
}

export function ChineseManagementBody({ children }: { children: ReactNode }) {
  return <LanguageContext.Provider value={null}>
    <ManagementLanguageContext.Provider value="zh-CN"><div lang="zh-CN">{children}</div></ManagementLanguageContext.Provider>
  </LanguageContext.Provider>;
}

export function useManagementLanguage() {
  return useContext(ManagementLanguageContext);
}

export type Translator = (key: MessageKey, ...values: unknown[]) => string;

const translators: Record<Language, Translator> = {
  "zh-CN": (key, ...values) => translate("zh-CN", key, ...values),
  en: (key, ...values) => translate("en", key, ...values),
};

export function useTranslator(): Translator {
  return translators[useLanguage()];
}

export function LanguageSelect() {
  const preference = useContext(LanguageContext);
  if (!preference) return null;
  const { language, choose } = preference;
  return <select className="language-select" aria-label={translate(language, "interfaceLanguage")} value={language} onChange={(event) => {
    const next = event.target.value;
    if (next === "zh-CN" || next === "en") choose(next);
  }}>
    <option value="zh-CN" lang="zh-CN">简体中文</option>
    <option value="en" lang="en">English</option>
  </select>;
}
