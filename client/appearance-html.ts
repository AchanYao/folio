import { readFileSync } from "node:fs";
import {
  APPEARANCE_KEYS, APPEARANCE_STYLES, SYSTEM_THEME_QUERY,
  applyAppearance, appearanceColor, readAppearance, resolveAppearance, type AppearancePalette,
} from "../shared/appearance.js";

export function readAppearancePalette(css = readFileSync("client/src/styles/tokens.css", "utf8")): AppearancePalette {
  return Object.fromEntries(APPEARANCE_STYLES.map((style) => [style, Object.fromEntries(
    (["light", "dark"] as const).map((theme) => {
      const marker = `[data-style="${style}"][data-theme="${theme}"]`;
      const start = css.indexOf(marker);
      if (start === -1) throw new Error(`Missing appearance selector ${marker}`);
      const block = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
      const values = Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([\d.]+ [\d.]+% [\d.]+%);/g)]
        .map(([, token, value]) => [token, value]));
      return [theme, values];
    }),
  )])) as AppearancePalette;
}

export function transformAppearanceHtml(html: string, palette = readAppearancePalette()): string {
  const themeColors = Object.fromEntries(APPEARANCE_STYLES.map((style) => [style, {
    light: appearanceColor(palette, style, "light", "--canvas"),
    dark: appearanceColor(palette, style, "dark", "--canvas"),
  }]));
  return html.replace('<meta name="theme-color" content="" />', `<meta name="theme-color" content="${themeColors[APPEARANCE_STYLES[0]]!.light}" />`)
    .replace("<!-- folio-appearance -->", `<script>(() => {
    const saved = (${readAppearance.toString()})(() => window.localStorage, ${JSON.stringify(APPEARANCE_KEYS)});
    const appearance = (${resolveAppearance.toString()})(saved, window.matchMedia?.(${JSON.stringify(SYSTEM_THEME_QUERY)})?.matches ?? false, new Date().getHours(), ${JSON.stringify(APPEARANCE_STYLES)});
    (${applyAppearance.toString()})(document, appearance, ${JSON.stringify(themeColors)}[appearance.style][appearance.theme]);
  })();</script>`);
}
