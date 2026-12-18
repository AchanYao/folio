// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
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
  const tokens = readFileSync("client/src/styles/tokens.css", "utf8");
  const dark = tokens.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/)?.[1] ?? "";
  expect(dark).toContain("--border: 225 9% 19%;");
  expect(dark).toContain("--muted: 225 10% 14%;");
  expect(dark).toContain("--background: 225 10% 10%;");
  expect(dark).toContain("--accent: 232 18% 21%;");
  expect(dark).toContain("--dialog-surface: 225 10% 13%;");
  expect(tokens).toMatch(/:root\s*\{[^}]*--muted:\s*220 14% 96%;/);
  expect(tokens).toMatch(/:root\s*\{[^}]*--background:\s*0 0% 100%;/);
  expect(tokens).toMatch(/:root\s*\{[^}]*--border:\s*220 13% 88%;/);
});

it("paints the canvas, surface panels, elevated popovers, and fine board borders from semantic tokens", () => {
  const shell = readStyle("shell.css");
  expect(shell).toMatch(/\.content\s*\{[^}]*background:\s*hsl\(var\(--muted\)\)/);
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
  expect(shell).toMatch(/\.manage-utility-actions \.ui-button\s*\{[^}]*min-height:\s*44px/);
  expect(shell).toContain('.shell[data-sidebar-collapsed="true"] .rail-utilities .language-select { display: none; }');
  expect(shell).toContain('.shell[data-sidebar-collapsed="true"] .rail-utility-actions { flex-direction: column; align-items: center; }');
  expect(readStyle("responsive.css")).toContain(".topbar { position: relative; flex-wrap: nowrap; }");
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
  expect(rule(".content")?.style.getPropertyValue("background")).toBe("hsl(var(--muted))");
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