// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Feedback, notify } from "../client/src/components/ui/feedback.js";

const sheet = new CSSStyleSheet();
sheet.replaceSync(readFileSync(new FileURL("../client/src/styles.css", import.meta.url), "utf8"));

function* styleRules(rules: CSSRuleList, motionSafe = false): Generator<{ rule: CSSStyleRule; motionSafe: boolean }> {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) yield { rule, motionSafe };
    if ("cssRules" in rule && !(rule instanceof CSSKeyframesRule)) {
      yield* styleRules(rule.cssRules as CSSRuleList, motionSafe || (
        rule instanceof CSSMediaRule && rule.conditionText === "(prefers-reduced-motion: no-preference)"
      ));
    }
  }
}

it("keeps interaction and entry motion behind the system preference", () => {
  const allowed = ["color", "background-color", "border-color", "box-shadow", "opacity", "transform"];
  const animated: string[] = [];
  const transitioning: string[] = [];
  for (const { rule, motionSafe } of styleRules(sheet.cssRules)) {
    const transition = rule.style.getPropertyValue("transition");
    const animation = rule.style.getPropertyValue("animation");
    if (!transition && !animation) continue;
    expect(motionSafe, rule.selectorText).toBe(true);
    if (transition) {
      for (const entry of transition.split(/,(?![^()]*\))/)) {
        expect(allowed, rule.selectorText).toContain(entry.trim().split(/\s+/)[0]);
      }
      transitioning.push(rule.selectorText);
    }
    if (animation) animated.push(rule.selectorText);
  }
  expect(transitioning.join(",")).toContain(".dropzone");
  expect(transitioning.join(",")).toContain(".search-option");
  expect(animated).toContain(".dialog-content[data-state=\"open\"]");
  expect(animated.join(",")).toContain(".feedback > span");
});

it("centers Radix content throughout its entry and declares no close animation", () => {
  const rules = [...styleRules(sheet.cssRules)].map(({ rule }) => rule);
  expect(rules.find((rule) => rule.selectorText === ".dialog-content")?.style.transform).toBe("translate(-50%, -50%)");
  const entry = rules.find((rule) => rule.selectorText === ".dialog-content[data-state=\"open\"]");
  const animation = entry?.style.getPropertyValue("animation").split(/\s+/)[0];
  expect(animation).toBeTruthy();
  const keyframes = [...sheet.cssRules].flatMap((rule) => rule instanceof CSSMediaRule ? [...rule.cssRules] : [])
    .find((rule): rule is CSSKeyframesRule => rule instanceof CSSKeyframesRule && rule.name === animation);
  expect(keyframes?.cssRules.length).toBeGreaterThan(0);
  for (const frame of keyframes?.cssRules ?? []) {
    if (!(frame instanceof CSSKeyframeRule)) continue;
    // Independent scale composes before transform and scales the centering translation too.
    expect(frame.style.getPropertyValue("scale")).toBe("");
    expect(frame.style.transform).toMatch(/^(?:|translate\(-50%, -50%\)(?: scale\([\d.]+\))?)$/);
  }
});

it("remounts the live toast for repeated messages and clears it in the expiration tick", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Feedback />));
    const region = host.querySelector('[role="status"][aria-live="polite"]');
    expect(region).not.toBeNull();
    expect([...styleRules(sheet.cssRules)].find(({ rule }) => rule.selectorText === ".feedback")?.rule.style.pointerEvents).toBe("none");
    await act(async () => notify("Saved"));
    const first = region?.firstElementChild;
    expect(first?.textContent).toBe("Saved");
    await act(async () => vi.advanceTimersByTime(4000));
    await act(async () => notify("Saved"));
    expect(region?.firstElementChild).not.toBe(first);
    await act(async () => vi.advanceTimersByTime(4499));
    expect(region?.textContent).toBe("Saved");
    await act(async () => vi.advanceTimersByTime(1));
    expect(region?.childElementCount).toBe(0);
    expect(region?.textContent).toBe("");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
