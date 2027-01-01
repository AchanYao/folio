import { useEffect, useState } from "react";
import { APPEARANCE_STYLES, type AppearanceStyle, type AppearanceTheme } from "@shared/appearance";

export type DocumentAppearance = {
  style: AppearanceStyle;
  theme: AppearanceTheme;
};

const VALID_STYLES = new Set<string>(APPEARANCE_STYLES);

export function readDocumentAppearance(): DocumentAppearance {
  if (typeof document === "undefined") {
    return { style: APPEARANCE_STYLES[0], theme: "light" };
  }
  const root = document.documentElement;
  const rawStyle = root.getAttribute("data-style") ?? "";
  const rawTheme = root.getAttribute("data-theme") ?? "";
  const style: AppearanceStyle = VALID_STYLES.has(rawStyle) ? (rawStyle as AppearanceStyle) : APPEARANCE_STYLES[0];
  const theme: AppearanceTheme = rawTheme === "dark" ? "dark" : "light";
  return { style, theme };
}

export function useDocumentAppearance(): DocumentAppearance {
  const [appearance, setAppearance] = useState<DocumentAppearance>(() => readDocumentAppearance());

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => {
      const next = readDocumentAppearance();
      setAppearance((current) => (current.style === next.style && current.theme === next.theme ? current : next));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-style", "data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  return appearance;
}
