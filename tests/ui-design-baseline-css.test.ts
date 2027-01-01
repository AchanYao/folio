// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readAppearancePalette } from "../client/appearance-html.js";
import { APPEARANCE_STYLES } from "../shared/appearance.js";
import { loadClientStylesCss } from "./css-helpers.js";

const css = loadClientStylesCss();
const sheet = new CSSStyleSheet();
sheet.replaceSync(css);

function readStyle(name: string): string {
  return readFileSync(`client/src/styles/${name}`, "utf8");
}

function rule(selector: string): CSSStyleRule | undefined {
  const collected: CSSStyleRule[] = [];
  const walk = (list: CSSRuleList) => {
    for (const entry of list) {
      if (entry instanceof CSSStyleRule) collected.push(entry);
      if ("cssRules" in entry && !(entry instanceof CSSKeyframesRule)) walk(entry.cssRules as CSSRuleList);
    }
  };
  walk(sheet.cssRules);
  return collected.find((entry) => entry.selectorText === selector);
}

function chipStyles(): Map<string, { background: string; color: string; border: string }> {
  const styles = new Map<string, { background: string; color: string; border: string }>();
  const walk = (list: CSSRuleList) => {
    for (const entry of list) {
      if (entry instanceof CSSStyleRule && entry.selectorText.includes(".chip[data-kind=")) {
        for (const match of entry.selectorText.matchAll(/\.chip\[data-kind="([^"]+)"\]/g)) {
          expect(styles.has(match[1]!), match[1]).toBe(false);
          styles.set(match[1]!, {
            background: entry.style.getPropertyValue("background"),
            color: entry.style.getPropertyValue("color"),
            border: entry.style.getPropertyValue("border"),
          });
        }
      }
      if ("cssRules" in entry && !(entry instanceof CSSKeyframesRule)) walk(entry.cssRules as CSSRuleList);
    }
  };
  walk(sheet.cssRules);
  return styles;
}

it("keeps light canvas/surface separation and low-contrast dark borders from the single token source", () => {
  const palettes = readAppearancePalette();
  const luminance = (triplet: string) => Number(triplet.split(" ")[2]?.slice(0, -1));
  for (const style of APPEARANCE_STYLES) {
    const { light, dark } = palettes[style];
    expect(luminance(light["--muted"]!)).toBeLessThan(luminance(light["--background"]!));
    expect(luminance(light["--border"]!)).toBeLessThan(luminance(light["--muted"]!));
    expect(luminance(dark["--canvas"]!)).toBeLessThan(luminance(dark["--muted"]!));
    expect(luminance(dark["--muted"]!)).toBeLessThan(luminance(dark["--background"]!));
    const darkBorderStep = luminance(dark["--border"]!) - luminance(dark["--background"]!);
    expect(darkBorderStep).toBeGreaterThan(0);
    expect(darkBorderStep).toBeLessThanOrEqual(11);
  }
});

it("paints the canvas, surface panels, elevated popovers, and fine board borders from semantic tokens", () => {
  const shell = readStyle("shell.css");
  expect(shell).toMatch(/\.content\s*\{[^}]*background:\s*hsl\(var\(--canvas\)\)/);
  expect(shell).toMatch(/\.horizon\s*\{[^}]*background:\s*hsl\(var\(--horizon\)\)/);
  expect(shell).toMatch(/\.search-panel\s*\{[^}]*background:\s*hsl\(var\(--dialog-surface\)\)/);
  expect(shell).toMatch(/\.search-panel\s*\{[^}]*box-shadow:\s*0 8px 24px hsl\(var\(--dialog-shadow\)\)/);
  expect(readStyle("board.css")).toMatch(/\.column\s*\{[^}]*border:\s*1px solid hsl\(var\(--border\)\)/);
  expect(readStyle("workflow-console.css")).toMatch(/\.console-frame\s*\{[^}]*background:\s*hsl\(var\(--background\)\)/);
  expect(readStyle("detail-workflow.css")).toMatch(/\.cost-card\s*\{[^}]*background:\s*hsl\(var\(--background\)\)/);
  expect(readStyle("detail.css")).toMatch(/\.comment-stage-options\s*\{[^}]*background:\s*hsl\(var\(--dialog-surface\)\)/);
  expect(readStyle("inbox.css")).toContain(".inbox-workspace[data-open=\"true\"][data-wide=\"true\"] .inbox-detail { background: hsl(var(--background))");
  expect(readStyle("hosts-schedules.css")).toMatch(/\.login\s*\{[^}]*background:\s*hsl\(var\(--muted\)\)/);
  expect(readStyle("settings.css")).not.toContain("#1c2129");
  expect(readStyle("settings.css")).not.toContain("#e4e6ea");
  const responsive = readStyle("responsive.css");
  expect(responsive).toMatch(/\.manage-utility-actions[^{}]*\{[^}]*min-height:\s*44px/);
  expect(responsive).toMatch(/:root\s*\{[^}]*--nav-h:\s*44px/);
  expect(shell).not.toMatch(/\.(?:topbar|rail-footer|sidebar-toggle)\b/);
  expect(responsive).not.toMatch(/\.(?:topbar|rail-footer|sidebar-toggle)\b/);
});

it("maps every status chip to one of the four semantic tone groups in primitives.css only", () => {
  const styles = chipStyles();
  const groups = {
    primary: ["running", "in_progress", "active", "agent", "starting"],
    warning: ["awaiting_review", "waiting_human", "human_only", "awaiting_delivery", "stage_timeout", "soft_limit", "upstream_closed"],
    danger: ["failed", "workflow_failed", "rejected", "blocked", "error", "execution_error", "runtime_interrupted", "permission", "paseo_unreachable", "needs_check", "stale", "hard_limit"],
    neutral: ["waiting_timer", "waiting_dependencies", "waiting_slot", "stage_wait_blocked", "paused", "closed", "backlog", "idle", "pending", "canceled", "skipped", "handled"],
    success: ["done", "completed", "delivered", "live", "succeeded"],
  } as const;
  const expected = Object.values(groups).flat();
  expect([...styles.keys()].sort()).toEqual([...expected].sort());
  for (const kind of groups.primary) {
    expect(styles.get(kind), kind).toMatchObject({ background: "hsl(var(--accent))", color: "hsl(var(--primary))" });
  }
  for (const kind of groups.warning) {
    expect(styles.get(kind), kind).toMatchObject({ background: "hsl(var(--warning-soft))", color: "hsl(var(--warning))" });
  }
  for (const kind of groups.danger) {
    expect(styles.get(kind), kind).toMatchObject({ background: "hsl(var(--destructive-soft))", color: "hsl(var(--destructive))" });
  }
  for (const kind of groups.neutral) {
    expect(styles.get(kind), kind).toMatchObject({
      background: "hsl(var(--muted))",
      color: "hsl(var(--muted-foreground))",
      border: "1px solid hsl(var(--border))",
    });
  }
  for (const kind of groups.success) {
    expect(styles.get(kind), kind).toMatchObject({ background: "hsl(var(--success-soft))", color: "hsl(var(--success))" });
  }
  expect(readStyle("detail-workflow.css")).not.toContain(".chip[data-kind=");
  expect(readStyle("workflow-console.css")).not.toContain(".chip[data-kind=");
});

it("does not hard-code hex, rgb, or rgba colors outside tokens.css", () => {
  const names = ["base.css", "shell.css", "primitives.css", "board.css", "detail.css", "inbox.css", "detail-workflow.css", "forms.css", "dialogs.css", "hosts-schedules.css", "responsive.css", "workflow-console.css", "templates.css", "motion.css", "settings.css"];
  for (const name of names) {
    const source = readStyle(name);
    expect(source, name).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source, name).not.toMatch(/rgba?\(/);
  }
  expect(rule(".content")?.style.getPropertyValue("background")).toBe("hsl(var(--canvas))");
});

it("keeps the detail timeline free of nested scrollbars and dashed disclosure frames", () => {
  const detail = readStyle("detail.css");
  const activity = rule(".activity");
  expect(activity?.style.getPropertyValue("max-height")).toBe("");
  expect(activity?.style.getPropertyValue("overflow-y")).toBe("");
  expect(detail).not.toContain(".activity-bubble");
  expect(detail).not.toContain('data-align="right"');
  expect(readStyle("responsive.css")).not.toMatch(/\.activity\s*\{[^}]*max-height/);
  expect(readStyle("forms.css")).not.toMatch(/(^|\n)\.stage-advanced\s*\{/);
  expect(readStyle("forms.css")).not.toContain("border: 1px dashed");
});

it("enforces narrow horizon compaction, in-flow 3-row paper layout, fold body styling, and coarse 44px targets", () => {
  const detail = readStyle("detail.css");
  const dialogs = readStyle("dialogs.css");
  const responsive = readStyle("responsive.css");
  const shell = readStyle("shell.css");

  expect(shell).toMatch(/\.hz-pending-num\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  expect(responsive).toMatch(/@media \(max-width: 640px\)\s*\{[\s\S]*?\.hz-group\s*\{[^}]*flex:\s*0 0 auto/);
  expect(responsive).toMatch(/@media \(max-width: 640px\)\s*\{[\s\S]*?\.hz-brand-text,\s*\.hz-pending-word\s*\{\s*display:\s*none;/);

  expect(detail).toMatch(/\.content:has\(> \.detail\.sheet-paper\)\s*\{[^}]*overflow:\s*hidden/);
  expect(detail).toMatch(/\.sheet-paper > \.sheet-scroll\s*\{[^}]*overflow-y:\s*auto/);
  expect(detail).toMatch(/\.sheet-composer-dock\s*\{[^}]*background:\s*hsl\(var\(--canvas\)\)/);
  expect(detail).toMatch(/\.sheet-composer-dock\s*\{[^}]*border-top:\s*1px solid hsl\(var\(--border\)\)/);
  expect(detail).not.toMatch(/\.sheet-paper-entry \.comment-composer:not\(\[data-docked\]\)/);
  expect(detail).toMatch(/\.sheet-paper \.sheet-composer-dock \.comment-composer\s*\{[^}]*position:\s*static/);
  expect(detail).toMatch(/\.sheet-paper \.sheet-composer-dock \.comment-composer\[data-docked="true"\]\s*\{[^}]*position:\s*static/);

  expect(detail).toMatch(/\.sheet-fold-body\s*\{[^}]*border-top:\s*1px solid hsl\(var\(--border\)\)/);
  expect(detail).not.toContain(".stage-fold-body");

  expect(detail).toMatch(/@media \(max-width: 960px\), \(any-pointer: coarse\)\s*\{\s*\.sheet-stage-strip \.stage-pill\s*\{[^}]*min-height:\s*44px/);
  for (const selector of [
    ".stage-fold-btn",
    ".active-stage-banner .ui-button",
    ".sheet-target-capsule",
    ".sheet-compat-btn",
    ".sheet-note-tool-btn",
    ".sheet-fold-earlier .ui-button",
    ".sheet-earlier-row .ui-button",
    ".sheet-chat-local-actions .ui-button",
    ".sheet-unknown-item .ui-button",
  ]) {
    expect(detail, selector).toContain(selector);
  }
  expect(detail).not.toContain(".sheet-route-toggle");
  expect(detail).not.toContain(".sheet-composer-routing");
  const coarseBlock = detail.match(/@media \(max-width: 960px\), \(any-pointer: coarse\)\s*\{[\s\S]*?\.stage-fold-btn[\s\S]*?\}\s*\}/)?.[0] ?? "";
  expect(coarseBlock).toContain("min-height: 44px");
  expect(dialogs).toMatch(/@media \(max-width: 960px\), \(any-pointer: coarse\)\s*\{\s*\.appearance-trigger\.ui-button\s*\{[^}]*min-height:\s*44px/);
  expect(dialogs).not.toMatch(/\(pointer:\s*coarse\)\s*\{\s*\.appearance-trigger/);
  expect(dialogs).toMatch(/\.appearance-styles\s+\.ui-button:last-child:nth-child\(odd\)\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
});

it("defaults :root:not([data-style]) to classic and keeps classic dark neutral charcoal with WCAG AA contrast", () => {
  const tokens = readStyle("tokens.css");
  expect(tokens).toMatch(/:root:not\(\[data-style\]\),\s*:is\(:root,\s*\.appearance-swatch\)\[data-style="classic"\]\[data-theme="light"\]/);
  expect(tokens).toMatch(/:root:not\(\[data-style\]\)\[data-theme="dark"\],\s*:is\(:root,\s*\.appearance-swatch\)\[data-style="classic"\]\[data-theme="dark"\]/);

  const classicDark = readAppearancePalette(tokens).classic.dark;
  const parseHsl = (triplet: string) => {
    const [h, s, l] = triplet.split(" ").map((part) => Number(part.replace("%", "")));
    return { h: h!, s: s!, l: l! };
  };
  const relativeLuminance = (triplet: string) => {
    const { h, s: sPct, l: lPct } = parseHsl(triplet);
    const s = sPct / 100;
    const l = lPct / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hh = (((h % 360) + 360) % 360) / 60;
    const x = c * (1 - Math.abs((hh % 2) - 1));
    const [r1, g1, b1] =
      hh < 1 ? [c, x, 0]
        : hh < 2 ? [x, c, 0]
          : hh < 3 ? [0, c, x]
            : hh < 4 ? [0, x, c]
              : hh < 5 ? [x, 0, c]
                : [c, 0, x];
    const m = l - c / 2;
    const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r1 + m) + 0.7152 * lin(g1 + m) + 0.0722 * lin(b1 + m);
  };
  const contrast = (a: string, b: string) => {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };

  for (const token of ["--horizon", "--canvas", "--muted", "--background", "--accent", "--border", "--foreground", "--muted-foreground"]) {
    expect(parseHsl(classicDark[token]!).s, `${token} saturation`).toBeLessThanOrEqual(5);
  }
  expect(parseHsl(classicDark["--horizon"]!).l).toBeLessThan(parseHsl(classicDark["--canvas"]!).l);
  expect(parseHsl(classicDark["--canvas"]!).l).toBeLessThan(parseHsl(classicDark["--muted"]!).l);
  expect(parseHsl(classicDark["--muted"]!).l).toBeLessThan(parseHsl(classicDark["--background"]!).l);
  expect(parseHsl(classicDark["--background"]!).l).toBeLessThan(parseHsl(classicDark["--border"]!).l);

  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["--foreground", "--horizon"],
    ["--foreground", "--canvas"],
    ["--foreground", "--muted"],
    ["--foreground", "--background"],
    ["--foreground", "--accent"],
    ["--muted-foreground", "--canvas"],
    ["--muted-foreground", "--muted"],
    ["--muted-foreground", "--background"],
    ["--muted-foreground", "--accent"],
    ["--primary", "--canvas"],
    ["--primary", "--background"],
    ["--primary", "--accent"],
    ["--primary-foreground", "--primary"],
    ["--primary-foreground", "--destructive"],
    ["--primary-foreground", "--warning"],
    ["--primary-foreground", "--success"],
    ["--warning", "--warning-soft"],
    ["--warning", "--background"],
    ["--destructive", "--destructive-soft"],
    ["--destructive", "--background"],
    ["--success", "--success-soft"],
    ["--success", "--background"],
  ];
  for (const [fg, bg] of pairs) {
    expect(contrast(classicDark[fg]!, classicDark[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  }
});