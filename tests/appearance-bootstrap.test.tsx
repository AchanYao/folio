// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { readAppearancePalette, transformAppearanceHtml } from "../client/appearance-html.js";
import { appearancePalette } from "../client/src/lib/appearance-palette.js";
import { buildSandboxedHtml } from "../client/src/views/detail/html-preview-sandbox.js";
import { APPEARANCE_STYLES, appearanceColor, resolveAppearance } from "../shared/appearance.js";

const cases = APPEARANCE_STYLES.flatMap((style) => [
  { style, mode: "light", hour: 23, minute: 0, systemDark: true, theme: "light" },
  { style, mode: "dark", hour: 7, minute: 0, systemDark: false, theme: "dark" },
  { style, mode: "auto", hour: 22, minute: 59, systemDark: true, theme: "light" },
  { style, mode: "auto", hour: 23, minute: 0, systemDark: false, theme: "dark" },
  { style, mode: "auto", hour: 6, minute: 59, systemDark: false, theme: "dark" },
  { style, mode: "auto", hour: 7, minute: 0, systemDark: true, theme: "light" },
] as const);
const html = transformAppearanceHtml(readFileSync("client/index.html", "utf8"));
const cssPalette = readAppearancePalette();

it.each(cases)("prepaints $style $mode at $hour:$minute with $theme", ({ style, mode, hour, minute, systemDark, theme }) => {
  const page = new DOMParser().parseFromString(html, "text/html");
  const preferences = new Map([["folio.style", style], ["folio.theme", mode]]);
  const localStorage = { getItem: (key: string) => preferences.get(key), setItem: vi.fn() };
  const window = { localStorage, matchMedia: () => ({ matches: systemDark }) };
  const Date = class { getHours = () => hour; getMinutes = () => minute; };
  for (const script of page.head.querySelectorAll("script:not([src]):not([type=module])")) {
    runInNewContext(script.textContent ?? "", { document: page, localStorage, window, Date, navigator });
  }
  expect(page.documentElement.dataset.style).toBe(style);
  expect(page.documentElement.dataset.theme).toBe(theme);
  expect(page.documentElement.style.colorScheme).toBe(theme);
  const runtime = resolveAppearance({ style, mode }, systemDark, hour, APPEARANCE_STYLES);
  expect(runtime).toEqual({ style, mode, theme });
  expect(page.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
    .toBe(appearanceColor(appearancePalette, runtime.style, runtime.theme, "--canvas"));
  expect(buildSandboxedHtml("<p>Preview</p>", theme, style))
    .toContain(`--paseo-surface-0: hsl(${cssPalette[style][theme]["--background"]});`);
  expect(localStorage.setItem).not.toHaveBeenCalled();
});
