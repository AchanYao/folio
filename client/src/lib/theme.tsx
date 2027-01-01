import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Palette } from "lucide-react";
import {
  APPEARANCE_KEYS, APPEARANCE_MODES, APPEARANCE_STYLES, SYSTEM_THEME_QUERY,
  applyAppearance, appearanceColor, readAppearance, resolveAppearance, type Appearance, type AppearanceMode, type AppearanceStyle,
} from "@shared/appearance";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { appearancePalette } from "./appearance-palette";
import { useTranslator } from "./language";

const savedAppearance = () => readAppearance(() => window.localStorage, APPEARANCE_KEYS);
const ThemeContext = createContext<(Appearance & { chooseStyle(style: AppearanceStyle): void; chooseMode(mode: AppearanceMode): void }) | null>(null);

export function useAppearance(): Appearance {
  const preference = useContext(ThemeContext);
  if (preference) return preference;
  const root = typeof document === "undefined" ? null : document.documentElement;
  return resolveAppearance({ style: root?.dataset.style ?? null, mode: root?.dataset.theme ?? null }, false, 12, APPEARANCE_STYLES);
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState(savedAppearance);
  const [media] = useState(() => window.matchMedia?.(SYSTEM_THEME_QUERY));
  const [systemDark, setSystemDark] = useState(() => media?.matches ?? false);
  const [hour, setHour] = useState(() => new Date().getHours());
  const current = resolveAppearance(preference, systemDark, hour, APPEARANCE_STYLES);
  const { style, theme, mode } = current;

  useLayoutEffect(() => {
    if (mode !== null || !media) return;
    const sync = () => setSystemDark(media.matches);
    media.addEventListener("change", sync);
    sync();
    return () => media.removeEventListener("change", sync);
  }, [media, mode]);

  useLayoutEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === null || event.key === APPEARANCE_KEYS.style || event.key === APPEARANCE_KEYS.mode) {
        setPreference(savedAppearance());
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useLayoutEffect(() => {
    if (mode !== "auto") return;
    let timeout: number;
    function sync() {
      window.clearTimeout(timeout);
      const now = new Date();
      setHour(now.getHours());
      timeout = window.setTimeout(sync, 60_000 - (now.getTime() % 60_000));
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [mode]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const changed = root.dataset.theme !== theme || root.dataset.style !== style;
    if (changed) root.dataset.themeChanging = "";
    applyAppearance(document, { style, theme }, appearanceColor(appearancePalette, style, theme, "--canvas"));
    if (changed) {
      void root.offsetWidth;
      delete root.dataset.themeChanging;
    }
  }, [style, theme]);

  function choose(key: keyof typeof APPEARANCE_KEYS, value: string) {
    setPreference((previous) => ({ ...previous, [key]: value }));
    try { localStorage.setItem(APPEARANCE_KEYS[key], value); } catch { /* Keep the choice on this page. */ }
  }

  return <ThemeContext.Provider value={{ ...current, chooseStyle: (value) => choose("style", value), chooseMode: (value) => choose("mode", value) }}>
    {children}
  </ThemeContext.Provider>;
}

const styleLabel = { atelier: "appearanceAtelier", instrument: "appearanceInstrument", forest: "appearanceForest", mono: "appearanceMono", classic: "appearanceClassic" } as const;
const styleHint = { atelier: "appearanceAtelierHint", instrument: "appearanceInstrumentHint", forest: "appearanceForestHint", mono: "appearanceMonoHint", classic: "appearanceClassicHint" } as const;
const modeLabel = { light: "appearanceLight", dark: "appearanceDark", auto: "appearanceAuto" } as const;

export function ThemeToggle() {
  const preference = useContext(ThemeContext);
  const [open, setOpen] = useState(false);
  const [horizon, setHorizon] = useState<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const t = useTranslator();
  if (!preference) return null;
  const { style, mode, theme } = preference;
  return <>
    <Button ref={trigger} type="button" className="appearance-trigger" variant="ghost" aria-label={t("appearance")} title={t("appearance")} aria-haspopup="dialog" aria-expanded={open} onClick={(event) => {
      setHorizon(event.currentTarget.closest(".horizon"));
      setOpen(true);
    }}>
      <Palette size={16} aria-hidden="true" />
      <span>{t(styleLabel[style])} · {t(modeLabel[mode ?? theme])}</span>
    </Button>
    <Dialog open={open} onOpenChange={setOpen} title={t("appearance")} className="appearance-popover" container={horizon}
      onCloseAutoFocus={(event) => { event.preventDefault(); trigger.current?.focus(); }}>
      <div className="appearance-styles" role="group" aria-label={t("appearanceStyle")}>
        {APPEARANCE_STYLES.map((option) => <Button key={option} type="button" variant="outline" aria-pressed={style === option}
          aria-label={t(styleLabel[option])} onClick={() => preference.chooseStyle(option)}>
          <strong>{t(styleLabel[option])}</strong>
          <span className="appearance-swatch" data-style={option} data-theme={theme} aria-hidden="true"><i /><i /><i /></span>
          <small>{t(styleHint[option])}</small>
        </Button>)}
      </div>
      <div className="appearance-modes seg" role="group" aria-label={t("appearanceMode")}>
        {APPEARANCE_MODES.map((option) => <button key={option} type="button" aria-pressed={(mode ?? theme) === option}
          onClick={() => preference.chooseMode(option)}>{t(modeLabel[option])}</button>)}
      </div>
      <Button className="appearance-done" type="button" variant="ghost" onClick={() => setOpen(false)}>{t("appearanceDone")}</Button>
    </Dialog>
  </>;
}
