// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Badge, type BadgeTone } from "../client/src/components/ui/badge.js";
import { ConstraintField } from "../client/src/components/ui/field.js";
import { Disclosure } from "../client/src/components/ui/disclosure.js";
import { Select } from "../client/src/components/ui/select.js";
import { loadClientStylesCss } from "./css-helpers.js";

const css = loadClientStylesCss();
const sheet = new CSSStyleSheet();
sheet.replaceSync(css);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function rules(): CSSStyleRule[] {
  const collected: CSSStyleRule[] = [];
  const walk = (list: CSSRuleList) => {
    for (const rule of list) {
      if (rule instanceof CSSStyleRule) collected.push(rule);
      if ("cssRules" in rule && !(rule instanceof CSSKeyframesRule)) walk(rule.cssRules as CSSRuleList);
    }
  };
  walk(sheet.cssRules);
  return collected;
}

it("renders Select sizes, forwards refs, and keeps native change/disabled behavior", async () => {
  const ref = { current: null as HTMLSelectElement | null };
  const onChange = vi.fn();
  await act(async () => root.render(
    <Select ref={ref} aria-label="Status" defaultValue="a" onChange={onChange}>
      <option value="a">A</option>
      <option value="b">B</option>
    </Select>,
  ));
  const select = host.querySelector("select");
  expect(select?.className).toContain("ui-select");
  expect(select?.getAttribute("data-size")).toBe("default");
  expect(ref.current).toBe(select);

  await act(async () => {
    if (!select) return;
    select.value = "b";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onChange).toHaveBeenCalledTimes(1);

  await act(async () => root.render(
    <Select aria-label="Status" size="sm" disabled htmlSize={3}>
      <option value="a">A</option>
    </Select>,
  ));
  const small = host.querySelector("select");
  expect(small?.getAttribute("data-size")).toBe("sm");
  expect((small as HTMLSelectElement).disabled).toBe(true);
  expect(small?.getAttribute("size")).toBe("3");
});

it("wires Select into ConstraintField validation attributes", async () => {
  await act(async () => root.render(
    <ConstraintField label="Project" hint="Pick one">
      <Select defaultValue="" required>
        <option value="">Choose</option>
        <option value="one">One</option>
      </Select>
    </ConstraintField>,
  ));
  const select = host.querySelector("select") as HTMLSelectElement;
  expect(select.id).toBeTruthy();
  expect(select.getAttribute("aria-describedby")).toContain("hint");
  await act(async () => {
    select.dispatchEvent(new Event("invalid", { bubbles: false, cancelable: true }));
  });
  expect(select.getAttribute("aria-invalid")).toBe("true");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it("ships Select styles with appearance reset, chevron token, color-scheme, focus ring, and 44px touch rule", () => {
  const tokenLight = css.match(/:root\s*\{[^}]*--select-chevron:\s*url\("data:image\/svg\+xml,[^"]+"/);
  const tokenDark = css.match(/:root\[data-theme="dark"\]\s*\{[^}]*--select-chevron:\s*url\("data:image\/svg\+xml,[^"]+"/);
  expect(tokenLight).not.toBeNull();
  expect(tokenDark).not.toBeNull();
  const selectRules = rules().filter((rule) => rule.selectorText?.includes(".ui-select"));
  const base = selectRules.find((rule) => rule.selectorText === ".ui-select");
  expect(base?.style.getPropertyValue("appearance")).toBe("none");
  expect(base?.style.getPropertyValue("color-scheme")).toBe("light");
  expect(base?.style.getPropertyValue("background-image")).toBe("var(--select-chevron)");
  expect(base?.style.getPropertyValue("padding-right")).toBe("28px");
  expect(selectRules.find((rule) => rule.selectorText === ':root[data-theme="dark"] .ui-select')?.style.getPropertyValue("color-scheme")).toBe("dark");
  const focus = selectRules.find((rule) => rule.selectorText === ".ui-select:focus-visible");
  expect(focus?.style.getPropertyValue("outline")).toContain("hsl(var(--primary))");
  const touch = selectRules.find((rule) =>
    rule.selectorText?.includes(".ui-select") && rule.style.getPropertyValue("min-height") === "44px",
  );
  expect(touch?.style.getPropertyValue("height")).toBe("44px");
  expect(touch?.style.getPropertyValue("line-height")).toBe("42px");
  expect(touch?.selectorText).toContain('.ui-select[data-size="sm"]');
  const primitives = readPrimitives();
  expect(primitives.indexOf(".ui-select")).toBeGreaterThan(primitives.indexOf("select { width: auto;"));
  expect(primitives).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
});

it("renders Badge tones with default neutral, merges className, and styles each tone from tokens", async () => {
  await act(async () => root.render(<Badge data-testid="b">Idle</Badge>));
  const neutral = host.querySelector('[data-testid="b"]');
  expect(neutral?.tagName).toBe("SPAN");
  expect(neutral?.getAttribute("data-tone")).toBe("neutral");
  expect(neutral?.className).toBe("ui-badge");

  const tones: BadgeTone[] = ["primary", "warning", "danger", "success"];
  for (const tone of tones) {
    await act(async () => root.render(<Badge tone={tone} className="extra">Status</Badge>));
    const badge = host.querySelector(".ui-badge");
    expect(badge?.getAttribute("data-tone")).toBe(tone);
    expect(badge?.className.split(" ").sort()).toEqual(["extra", "ui-badge"]);
    const rule = rules().find((entry) => entry.selectorText === `.ui-badge[data-tone="${tone}"]`);
    expect(rule).toBeDefined();
    expect(rule?.style.getPropertyValue("background")).toContain("hsl(var(--");
    expect(rule?.style.getPropertyValue("color")).toContain("hsl(var(--");
  }
  const danger = rules().find((entry) => entry.selectorText === '.ui-badge[data-tone="danger"]');
  expect(danger?.style.getPropertyValue("background")).toContain("--destructive-soft");
  expect(rules().find((entry) => entry.selectorText === '.ui-badge[data-tone="success"]')?.style.getPropertyValue("background")).toContain("--success-soft");
  expect(rules().find((entry) => entry.selectorText === '.ui-badge[data-tone="warning"]')?.style.getPropertyValue("background")).toContain("--warning-soft");
  const neutralRule = rules().find((entry) => entry.selectorText === '.ui-badge[data-tone="neutral"]');
  expect(neutralRule?.style.getPropertyValue("background")).toContain("--muted");
  expect(neutralRule?.style.getPropertyValue("border-color")).toContain("--border");
});

it("renders Disclosure collapsed by default and toggles uncontrolled state with summary and meta", async () => {
  const onOpenChange = vi.fn();
  const onToggle = vi.fn();
  const ref = { current: null as HTMLDetailsElement | null };
  await act(async () => root.render(
    <Disclosure ref={ref} summary="Advanced" meta="3 items" onOpenChange={onOpenChange} onToggle={onToggle}>
      <p>Body</p>
    </Disclosure>,
  ));
  const details = host.querySelector("details") as HTMLDetailsElement;
  expect(details.className).toContain("ui-disclosure");
  expect(ref.current).toBe(details);
  expect(details.open).toBe(false);
  expect(host.querySelector(".ui-disclosure-summary")?.textContent).toContain("Advanced");
  expect(host.querySelector(".ui-disclosure-meta")?.textContent).toBe("3 items");
  const summary = host.querySelector("summary") as HTMLElement;
  summary.focus();
  expect(document.activeElement).toBe(summary);

  await act(async () => {
    summary.click();
  });
  expect(details.open).toBe(true);
  expect(onOpenChange).toHaveBeenCalledWith(true);
  expect(onToggle).toHaveBeenCalled();

  await act(async () => {
    (host.querySelector("summary") as HTMLElement).click();
  });
  expect(details.open).toBe(false);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);

  await act(async () => root.render(
    <Disclosure key="default-open" summary="Open" defaultOpen><span>Visible</span></Disclosure>,
  ));
  expect((host.querySelector("details") as HTMLDetailsElement).open).toBe(true);
});

it("keeps Disclosure controllable through open and reports onOpenChange", async () => {
  const onOpenChange = vi.fn();
  await act(async () => root.render(
    <Disclosure summary="Controlled" open={false} onOpenChange={onOpenChange}>Body</Disclosure>,
  ));
  const details = host.querySelector("details") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  await act(async () => {
    (host.querySelector("summary") as HTMLElement).click();
  });
  expect(onOpenChange).toHaveBeenCalledWith(true);
  expect(details.open).toBe(false);
  await act(async () => root.render(
    <Disclosure summary="Controlled" open={false} onOpenChange={onOpenChange}>Body</Disclosure>,
  ));
  expect(details.open).toBe(false);
  await act(async () => root.render(
    <Disclosure summary="Controlled" open onOpenChange={onOpenChange}>Body</Disclosure>,
  ));
  expect(details.open).toBe(true);
  await act(async () => {
    (host.querySelector("summary") as HTMLElement).click();
  });
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(details.open).toBe(true);
  await act(async () => root.render(
    <Disclosure summary="Controlled" open onOpenChange={onOpenChange}>Body</Disclosure>,
  ));
  expect(details.open).toBe(true);
});

it("styles Disclosure with a solid border, focus ring, chevron rotation in motion CSS, and 44px touch target", () => {
  const disclosureRules = rules().filter((rule) => rule.selectorText?.includes(".ui-disclosure"));
  const rootRule = disclosureRules.find((rule) => rule.selectorText === ".ui-disclosure");
  expect(rootRule?.style.getPropertyValue("border")).toBe("1px solid hsl(var(--border))");
  const summary = disclosureRules.find((rule) => rule.selectorText === ".ui-disclosure-summary");
  expect(summary?.style.getPropertyValue("list-style")).toBe("none");
  expect(disclosureRules.find((rule) => rule.selectorText === ".ui-disclosure-summary:focus-visible")?.style.getPropertyValue("outline")).toContain("hsl(var(--primary))");
  expect(rules().find((rule) => rule.selectorText === ".ui-disclosure[open] > .ui-disclosure-summary .ui-disclosure-chevron")?.style.getPropertyValue("transform")).toBe("rotate(90deg)");
  const touch = disclosureRules.find((rule) => rule.selectorText === ".ui-disclosure-summary" && rule.style.getPropertyValue("min-height") === "44px");
  expect(touch).toBeDefined();
  expect(readFileSync("client/src/styles/primitives.css", "utf8")).toContain(".ui-disclosure-summary::-webkit-details-marker");
  const motion = rules().find((rule) => rule.selectorText === ".ui-disclosure-chevron" && rule.style.getPropertyValue("transition"));
  expect(motion?.style.getPropertyValue("transition")).toContain("transform");
  // The existing hosts-schedules .disclosure stays untouched.
  expect(rules().some((rule) => rule.selectorText === ".disclosure")).toBe(true);
});

function readPrimitives(): string {
  return readFileSync("client/src/styles/primitives.css", "utf8");
}