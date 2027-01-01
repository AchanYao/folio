export const APPEARANCE_STYLES = ["classic", "atelier", "instrument", "forest", "mono"] as const;
export const APPEARANCE_MODES = ["light", "dark", "auto"] as const;
export const APPEARANCE_KEYS = { style: "folio.style", mode: "folio.theme" } as const;
export const SYSTEM_THEME_QUERY = "(prefers-color-scheme: dark)";

export type AppearanceStyle = typeof APPEARANCE_STYLES[number];
export type AppearanceMode = typeof APPEARANCE_MODES[number];
export type AppearanceTheme = Exclude<AppearanceMode, "auto">;
export type AppearancePalette = Record<AppearanceStyle, Record<AppearanceTheme, Record<string, string>>>;
export type Appearance = { style: AppearanceStyle; mode: AppearanceMode | null; theme: AppearanceTheme };

// These helpers also run in the synchronous pre-paint script. Keep dependencies explicit.
export function readAppearance(getStorage: () => Pick<Storage, "getItem">, keys: typeof APPEARANCE_KEYS) {
  try {
    const storage = getStorage();
    return { style: storage.getItem(keys.style), mode: storage.getItem(keys.mode) };
  } catch {
    return { style: null, mode: null };
  }
}

export function resolveAppearance(
  saved: { style: string | null; mode: string | null }, systemDark: boolean, hour: number,
  styles: typeof APPEARANCE_STYLES,
): Appearance {
  const style = styles.find((value) => value === saved.style) ?? styles[0];
  const mode = saved.mode === "light" || saved.mode === "dark" || saved.mode === "auto" ? saved.mode : null;
  const dark = mode === "dark" || (mode === "auto" ? hour >= 23 || hour < 7 : mode === null && systemDark);
  return { style, mode, theme: dark ? "dark" : "light" };
}

export function applyAppearance(doc: Document, appearance: { style: AppearanceStyle; theme: AppearanceTheme }, color: string) {
  const root = doc.documentElement;
  root.dataset.style = appearance.style;
  root.dataset.theme = appearance.theme;
  root.style.colorScheme = appearance.theme;
  doc.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}

export function appearanceColor(palette: AppearancePalette, style: AppearanceStyle, theme: AppearanceTheme, token: string) {
  const value = palette[style][theme][token];
  if (!value) throw new Error(`Missing ${style}/${theme} appearance token ${token}`);
  return `hsl(${value})`;
}
