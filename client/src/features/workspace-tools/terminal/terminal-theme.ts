import type { ITheme } from "@xterm/xterm";

type HslTriplet = { h: number; s: number; l: number };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseHslTriplet(raw: string): HslTriplet | null {
  const cleaned = raw.trim().replace(/\/.*$/, "").trim();
  const match = /^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)%\s+(-?\d+(?:\.\d+)?)%$/.exec(cleaned);
  if (!match) return null;
  const h = ((Number(match[1]) % 360) + 360) % 360;
  const s = clamp(Number(match[2]), 0, 100);
  const l = clamp(Number(match[3]), 0, 100);
  if (Number.isNaN(h) || Number.isNaN(s) || Number.isNaN(l)) return null;
  return { h, s, l };
}

function hslToRgb(h: number, sPercent: number, lPercent: number): [number, number, number] {
  const s = clamp(sPercent, 0, 100) / 100;
  const l = clamp(lPercent, 0, 100) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hh = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  const [r1, g1, b1]: [number, number, number] =
    hh < 1 ? [c, x, 0]
      : hh < 2 ? [x, c, 0]
        : hh < 3 ? [0, c, x]
          : hh < 4 ? [0, x, c]
            : hh < 5 ? [x, 0, c]
              : [c, 0, x];
  const m = l - c / 2;
  return [
    Math.round(clamp((r1 + m) * 255, 0, 255)),
    Math.round(clamp((g1 + m) * 255, 0, 255)),
    Math.round(clamp((b1 + m) * 255, 0, 255)),
  ];
}

function toHex(rgb: [number, number, number]): string {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function hslHex(triplet: HslTriplet, alpha?: number): string {
  const rgb = hslToRgb(triplet.h, triplet.s, triplet.l);
  if (alpha === undefined) return toHex(rgb);
  const a = Math.round(clamp(alpha, 0, 1) * 255).toString(16).padStart(2, "0");
  return `${toHex(rgb)}${a}`;
}

function shiftLightness(triplet: HslTriplet, delta: number, satDelta = 0): HslTriplet {
  return {
    h: triplet.h,
    s: clamp(triplet.s + satDelta, 0, 100),
    l: clamp(triplet.l + delta, 5, 96),
  };
}

function deriveHue(base: HslTriplet, targetHue: number, isDark: boolean): HslTriplet {
  return {
    h: targetHue,
    s: clamp(Math.max(base.s, isDark ? 55 : 52), 45, 78),
    l: isDark ? 66 : 36,
  };
}

function readToken(style: CSSStyleDeclaration, name: string, fallback: HslTriplet): HslTriplet {
  const parsed = parseHslTriplet(style.getPropertyValue(name));
  return parsed ?? fallback;
}

/**
 * Derive xterm.js ITheme dynamically from `client/src/styles/tokens.css` CSS variables
 * across all five styles (`classic`, `atelier`, `instrument`, `forest`, `mono`) in light and dark modes.
 */
export function resolveTerminalTheme(root: Element = document.documentElement): ITheme {
  const style = window.getComputedStyle(root);
  const isDark = root.getAttribute("data-theme") === "dark";

  const background = readToken(style, "--background", isDark ? { h: 220, s: 4, l: 12 } : { h: 0, s: 0, l: 100 });
  const foreground = readToken(style, "--foreground", isDark ? { h: 220, s: 5, l: 93 } : { h: 222, s: 18, l: 11 });
  const primary = readToken(style, "--primary", isDark ? { h: 234, s: 62, l: 70 } : { h: 238, s: 73, l: 61 });
  const muted = readToken(style, "--muted", isDark ? { h: 220, s: 4, l: 10 } : { h: 220, s: 14, l: 96 });
  const mutedFg = readToken(style, "--muted-foreground", isDark ? { h: 218, s: 5, l: 61 } : { h: 220, s: 8, l: 43 });
  const destructive = readToken(style, "--destructive", isDark ? { h: 3, s: 76, l: 70 } : { h: 0, s: 72, l: 42 });
  const success = readToken(style, "--success", isDark ? { h: 152, s: 42, l: 60 } : { h: 152, s: 45, l: 28 });
  const warning = readToken(style, "--warning", isDark ? { h: 36, s: 72, l: 65 } : { h: 32, s: 70, l: 32 });

  const blue = deriveHue(primary, 215, isDark);
  const magenta = deriveHue(primary, 295, isDark);
  const cyan = deriveHue(success, 186, isDark);

  const brightShift = isDark ? 10 : -8;
  const black = isDark ? shiftLightness(background, -6) : shiftLightness(foreground, 6);
  const brightBlack = mutedFg;
  const white = isDark ? shiftLightness(foreground, -8) : shiftLightness(muted, -18);
  const brightWhite = isDark ? shiftLightness(foreground, 4) : shiftLightness(background, -4);

  return {
    background: hslHex(background),
    foreground: hslHex(foreground),
    cursor: hslHex(primary),
    cursorAccent: hslHex(background),
    selectionBackground: hslHex(primary, isDark ? 0.34 : 0.22),
    selectionInactiveBackground: hslHex(mutedFg, 0.2),
    black: hslHex(black),
    red: hslHex(destructive),
    green: hslHex(success),
    yellow: hslHex(warning),
    blue: hslHex(blue),
    magenta: hslHex(magenta),
    cyan: hslHex(cyan),
    white: hslHex(white),
    brightBlack: hslHex(brightBlack),
    brightRed: hslHex(shiftLightness(destructive, brightShift, 6)),
    brightGreen: hslHex(shiftLightness(success, brightShift, 6)),
    brightYellow: hslHex(shiftLightness(warning, brightShift, 6)),
    brightBlue: hslHex(shiftLightness(blue, brightShift, 6)),
    brightMagenta: hslHex(shiftLightness(magenta, brightShift, 6)),
    brightCyan: hslHex(shiftLightness(cyan, brightShift, 6)),
    brightWhite: hslHex(brightWhite),
  };
}

export function resolveTerminalFontFamily(root: Element = document.documentElement): string {
  const mono = window.getComputedStyle(root).getPropertyValue("--mono").trim();
  return mono || '"IBM Plex Mono", ui-monospace, monospace';
}
