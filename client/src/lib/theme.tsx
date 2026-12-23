import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslator } from "./language";

type Theme = "light" | "dark";
const storageKey = "folio.theme";
const systemQuery = "(prefers-color-scheme: dark)";
// Keep in sync with --background in client/src/styles/tokens.css and the inline script in client/index.html.
const themeColors: Record<Theme, string> = {
  light: "#ffffff",
  dark: "#17181c",
};

function savedTheme(): Theme | null {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* The system default still works without storage. */ }
  return null;
}

const ThemeContext = createContext<{ theme: Theme; choose: (theme: Theme) => void } | null>(null);

export function useTheme(): Theme {
  const preference = useContext(ThemeContext);
  if (preference) return preference.theme;
  if (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark") return "dark";
  return "light";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState(savedTheme);
  const [media] = useState(() => window.matchMedia?.(systemQuery));
  const [systemTheme, setSystemTheme] = useState<Theme>(() => media?.matches ? "dark" : "light");
  const theme = preference ?? systemTheme;

  useLayoutEffect(() => {
    if (preference !== null || !media) return;
    const sync = () => setSystemTheme(media.matches ? "dark" : "light");
    media.addEventListener("change", sync);
    sync();
    return () => media.removeEventListener("change", sync);
  }, [media, preference]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const changed = root.dataset.theme !== theme;
    if (changed) root.dataset.themeChanging = "";
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", themeColors[theme]);
    if (changed) {
      // Commit the palette with zero-duration transitions before restoring interaction motion.
      void root.offsetWidth;
      delete root.dataset.themeChanging;
    }
  }, [theme]);

  function choose(next: Theme) {
    setPreference(next);
    try { localStorage.setItem(storageKey, next); } catch { /* Keep the explicit choice for this page. */ }
  }

  return <ThemeContext.Provider value={{ theme, choose }}>{children}</ThemeContext.Provider>;
}

export function ThemeToggle() {
  const preference = useContext(ThemeContext);
  const t = useTranslator();
  if (!preference) return null;
  const next = preference.theme === "light" ? "dark" : "light";
  const label = t(next === "dark" ? "switchToDarkMode" : "switchToLightMode");
  const Icon = next === "dark" ? Moon : Sun;
  return <Button type="button" className="theme-toggle" variant="outline" aria-label={label} title={label} onClick={() => preference.choose(next)}>
    <Icon size={16} aria-hidden="true" />
  </Button>;
}
