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

function rules(): CSSStyleRule[] {
  const collected: CSSStyleRule[] = [];
  const walk = (list: CSSRuleList) => {
    for (const entry of list) {
      if (entry instanceof CSSStyleRule) collected.push(entry);
      if ("cssRules" in entry && !(entry instanceof CSSKeyframesRule)) walk(entry.cssRules as CSSRuleList);
    }
  };
  walk(sheet.cssRules);
  return collected;
}

function rule(selector: string): CSSStyleRule | undefined {
  return rules().find((entry) => entry.selectorText.replace(/\s+/g, " ").trim() === selector);
}

it("pads embedded overview detail panes and keeps row text clear of the selection bar", () => {
  expect(parseFloat(rule(".detail.detail-page.inbox-embed")!.style.getPropertyValue("padding-left"))).toBeGreaterThanOrEqual(12);
  expect(parseFloat(rule(".detail.detail-page.inbox-embed")!.style.getPropertyValue("padding-right"))).toBeGreaterThanOrEqual(12);
  expect(parseFloat(rule(".inbox-done")!.style.getPropertyValue("padding-left"))).toBeGreaterThanOrEqual(12);
  expect(readStyle("inbox.css")).toMatch(/\.detail\.detail-page\.inbox-embed\[data-inbox-narrow="true"\] \{ padding: 0 12px /);
  expect(rule(".row-link")?.style.getPropertyValue("padding")).toBe("8px 10px");
});

it("separates section headings from panels, lists, and the inbox eyebrow", () => {
  expect(rule(".panel > .pool-head")?.style.getPropertyValue("margin-bottom")).toBe("10px");
  expect(parseFloat(rule(".inbox-head .console-label")!.style.getPropertyValue("margin-bottom"))).toBeLessThan(
    parseFloat(rule(".inbox-head")!.style.getPropertyValue("margin-bottom")),
  );
});

it("keeps board column hints close to headings and separated from cards", () => {
  expect(parseFloat(rule(".column header")!.style.getPropertyValue("margin-bottom"))).toBeLessThan(
    parseFloat(rule(".column > .tiny")!.style.getPropertyValue("margin-bottom")),
  );
  expect(rule(".column .cards")?.style.getPropertyValue("gap")).toBe("8px");
  expect(rule(".task-card-shell")?.style.getPropertyValue("padding")).toBe("10px");
  expect(rule(".task-card h3")?.style.getPropertyValue("margin")).toBe("4px 0px 6px");
  expect(rule(".task-agent-row")?.style.getPropertyValue("margin-top")).toBe("6px");
});

it("aligns toolbars and clears page-level notes from following content", () => {
  expect(rule(".toolbar")?.style.getPropertyValue("align-items")).toBe("center");
  expect(rule(".seg button")?.style.getPropertyValue("min-height")).toBe("30px");
  expect(rule(".page-wrap > .note")?.style.getPropertyValue("margin-bottom")).toBe("12px");
});

it("gives the detail page a clear vertical rhythm and console disclosures breathing room", () => {
  expect(rule(".detail.detail-page")?.style.getPropertyValue("gap")).toBe("16px");
  expect(rule(".comment-composer")?.style.getPropertyValue("margin-top")).toBe("4px");
  expect(rule(".comment-composer")?.style.getPropertyValue("padding-top")).toBe("12px");
  expect(rule(".run-result")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".history-run + .history-run")?.style.getPropertyValue("margin-top")).toBe("8px");
  expect(rule(".archived-stage-history > .tiny")?.style.getPropertyValue("margin")).toBe("0px 0px 8px");
  expect(rule(".console-body > .detail-actions")?.style.getPropertyValue("margin-top")).toBe("10px");
});

it("keeps grid-hosted segmented controls and stop reason chips content-sized", () => {
  expect(rule(".section > .seg")?.style.getPropertyValue("justify-self")).toBe("start");
  expect(rule(".stop-reason > .chip")?.style.getPropertyValue("justify-self")).toBe("start");
});

it("removes stacked page-head, section toolbar, and first rail heading spacing", () => {
  expect(rule(".stack > .page-head")?.style.getPropertyValue("margin-bottom")).toBe("0px");
  expect(rule(".section > .toolbar")?.style.getPropertyValue("margin-bottom")).toBe("0px");
  expect(rule(".nav > .rail-heading:first-child")?.style.getPropertyValue("margin-top")).toBe("2px");
});

it("keeps desktop checkbox labels compact while preserving 44px touch targets", () => {
  const primitives = readStyle("primitives.css");
  expect(primitives).toMatch(/label\.tiny:has\(input\[type="checkbox"\]\),\s*label\.tiny:has\(input\[type="radio"\]\) \{\s*display: inline-flex;[\s\S]*?min-height: 24px;/);
  expect(primitives).toMatch(/@media \(max-width: 960px\), \(any-pointer: coarse\) \{[\s\S]*?label\.tiny:has\(input\[type="checkbox"\][\s\S]*?min-height: 44px/);
});

it("separates dialog titles, secrets, host card headings, and model-switch panels", () => {
  expect(rule(".dialog-title:not(:has(+ .dialog-desc))")?.style.getPropertyValue("margin-bottom")).toBe("12px");
  expect(rule(".dialog-content > .secret")?.style.getPropertyValue("margin-bottom")).toBe("12px");
  expect(rule(".host-card-head > div:not(.detail-actions)")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".host-card-head > div:not(.detail-actions)")?.style.getPropertyValue("gap")).toBe("4px");
  expect(rule(".model-switch .panel")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".model-switch .panel")?.style.getPropertyValue("gap")).toBe("10px");
  expect(rule(".model-switch .panel > .ui-button")?.style.getPropertyValue("justify-self")).toBe("start");
  expect(rule(".model-switch .panel > .ui-button")?.style.getPropertyValue("width")).toBe("fit-content");
  expect(rule(".model-switch .panel > .ui-button")?.style.getPropertyValue("max-width")).toBe("100%");
  expect(rule(".panel > h3 + .ui-button")?.style.getPropertyValue("margin-bottom")).toBe("8px");
  expect(rule(".dialog-content > .note:not(:last-child)")?.style.getPropertyValue("margin-bottom")).toBe("12px");
});

it("spaces detail decision dock, stage controls, tabs, and share dialog without zero-gap collisions", () => {
  expect(rule(".decision-dock")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".decision-dock")?.style.getPropertyValue("gap")).toBe("8px");
  expect(rule(".workflow-controls:not(:has(.section:not(:empty)))")?.style.getPropertyValue("display")).toBe("none");
  expect(rule(".console-index")?.style.getPropertyValue("display")).toBe("flex");
  expect(rule(".console-index")?.style.getPropertyValue("flex-direction")).toBe("column");
  expect(rule(".console-index")?.style.getPropertyValue("gap")).toBe("4px");
  expect(rule(".console-index .console-label")?.style.getPropertyValue("margin-bottom")).toBe("4px");
  expect(readStyle("workflow-console.css")).toMatch(/\.console-index \{ display:flex; flex-direction:row; gap:6px;/);
  expect(rule(".tabs")?.style.getPropertyValue("gap")).toBe("4px");
  expect(rule(".share-link-row > .ui-button")?.style.getPropertyValue("justify-self")).toBe("start");
  expect(rule(".share-link-row > .ui-button")?.style.getPropertyValue("width")).toBe("fit-content");
  expect(rule(".share-form ~ *")?.style.getPropertyValue("margin-top")).toBe("12px");
  expect(rule(".share-form + div")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".share-form + div")?.style.getPropertyValue("gap")).toBe("8px");
  expect(rule(".task-detail-heading > .chips:first-child")?.style.getPropertyValue("gap")).toBe("8px");
  expect(rule(".timeout-warning .detail-actions")?.style.getPropertyValue("margin-top")).toBe("4px");
  expect(rule(".thumb-slot:has(.detail-actions)")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".thumb-slot:has(.detail-actions)")?.style.getPropertyValue("gap")).toBe("8px");
  expect(rule(".note:has(> .ui-button)")?.style.getPropertyValue("display")).toBe("grid");
  expect(rule(".note:has(> .ui-button)")?.style.getPropertyValue("gap")).toBe("8px");
});