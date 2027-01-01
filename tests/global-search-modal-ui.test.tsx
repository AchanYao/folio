// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalSearch, useGlobalSearch } from "../client/src/features/shell/global-search.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import type { FolioLanguage } from "../shared/dto/common.js";
import { loadClientStylesCss } from "./css-helpers.js";

let root: Root | null = null;
let styleTag: HTMLStyleElement | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  styleTag?.remove();
  styleTag = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function installStyles() {
  styleTag = document.createElement("style");
  styleTag.textContent = loadClientStylesCss();
  document.head.appendChild(styleTag);
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function SearchHarness({
  language = "zh-CN",
  singleKeyEnabled = true,
  initialQuery = "",
  onUnderlyingClick,
}: {
  language?: FolioLanguage;
  singleKeyEnabled?: boolean;
  initialQuery?: string;
  onUnderlyingClick?: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const search = useGlobalSearch({
    signedIn: false,
    onExpired: () => {},
    view: "board",
    taskId: null,
    query,
    setQuery,
    debouncedQuery: query,
    clearQuery: () => setQuery(""),
    searchRef,
    openSearchHit: () => {},
    showOnBoard: () => {},
    showSearchOnBoard: () => {},
  });

  return (
    <LanguageProvider key={language}>
      <div>
        <button type="button" className="hz-search" onClick={() => search.openSearch(true)}>
          Open
        </button>
        <button type="button" className="underlying-action" onClick={onUnderlyingClick}>
          Underlying
        </button>
        <GlobalSearch
          search={search}
          platform="apple"
          singleKeyEnabled={singleKeyEnabled}
          onNavigate={() => {}}
        />
      </div>
    </LanguageProvider>
  );
}

async function mountHarness(props: Parameters<typeof SearchHarness>[0] = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, props.language ?? "zh-CN");
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<SearchHarness {...props} />);
  });
  return host;
}

describe("GlobalSearch modal stacking, backdrop click, and action controls", () => {
  it("stacks .cmd-modal above .overlay-backdrop with pointer-events enabled and flex header layout", async () => {
    installStyles();
    const host = await mountHarness({ initialQuery: "tsk_demo" });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".hz-search")!.click();
    });

    const layer = host.querySelector<HTMLElement>(".cmd-layer")!;
    const backdrop = host.querySelector<HTMLElement>(".overlay-backdrop")!;
    const modal = host.querySelector<HTMLElement>(".cmd-modal")!;
    const field = host.querySelector<HTMLElement>(".cmd-head .search-field")!;
    const input = host.querySelector<HTMLInputElement>(".cmd-head input.search")!;

    expect(backdrop.parentElement).toBe(layer);
    expect(modal.parentElement).toBe(layer);
    expect(backdrop.contains(modal)).toBe(false);
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");

    const layerStyle = getComputedStyle(layer);
    const backdropStyle = getComputedStyle(backdrop);
    const modalStyle = getComputedStyle(modal);
    const fieldStyle = getComputedStyle(field);
    const inputStyle = getComputedStyle(input);

    expect(Number(layerStyle.zIndex)).toBe(70);
    expect(layerStyle.pointerEvents).toBe("none");

    expect(backdropStyle.pointerEvents).toBe("auto");
    expect(modalStyle.pointerEvents).toBe("auto");
    expect(Number.isFinite(Number(backdropStyle.zIndex))).toBe(true);
    expect(Number.isFinite(Number(modalStyle.zIndex))).toBe(true);
    expect(Number(modalStyle.zIndex)).toBeGreaterThan(Number(backdropStyle.zIndex));

    expect(fieldStyle.display).toBe("flex");
    expect(inputStyle.paddingLeft).toBe("0px");
    expect(inputStyle.paddingRight).toBe("0px");

    // Verify other overlay z-index tiers remain untouched in the stylesheet
    const css = loadClientStylesCss();
    expect(css).toMatch(/\.dialog-overlay\s*\{[^}]*z-index:\s*50;/);
    expect(css).toMatch(/\.hz-popover\s*\{[^}]*z-index:\s*55;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*960px\),\s*\(any-pointer:\s*coarse\)\s*\{[\s\S]*?\.cmd-head\s+\.search-kbd,\s*\.cmd-head\s+\.search-kbd\s*\+\s*\.cmd-head-sep\s*\{\s*display:\s*none;\s*\}/);
  });

  it("closes the modal on backdrop click, keeps it open on inside click, and restores focus to trigger", async () => {
    const onUnderlyingClick = vi.fn();
    const host = await mountHarness({ onUnderlyingClick });
    const trigger = host.querySelector<HTMLButtonElement>(".hz-search")!;
    trigger.focus();
    await act(async () => {
      trigger.click();
    });

    expect(host.querySelector(".cmd-modal")).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector("input.search"));

    // Clicking inside the modal must not close it.
    await act(async () => {
      host.querySelector<HTMLElement>(".cmd-head")!.click();
    });
    expect(host.querySelector(".cmd-modal")).not.toBeNull();

    // Clicking the backdrop closes the modal immediately and restores focus to trigger.
    await act(async () => {
      host.querySelector<HTMLElement>(".overlay-backdrop")!.click();
    });
    expect(host.querySelector(".cmd-modal")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onUnderlyingClick).not.toHaveBeenCalled();
  });

  it.each([
    { language: "zh-CN" as const, clearText: "清空", clearLabel: "清除搜索", closeLabel: "关闭检索" },
    { language: "en" as const, clearText: "Clear", clearLabel: "Clear search", closeLabel: "Close search" },
  ])("renders distinct clear text and Esc keycap button without duplicate X icons ($language)", async ({ language, clearText, clearLabel, closeLabel }) => {
    const host = await mountHarness({ language, singleKeyEnabled: true });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".hz-search")!.click();
    });

    const modal = host.querySelector<HTMLElement>(".cmd-modal")!;
    const input = host.querySelector<HTMLInputElement>("input.search")!;

    // Empty state: shows / hint, hides clear button, shows Esc close button without X svg.
    expect(modal.querySelector(".search-clear")).toBeNull();
    expect(modal.querySelector(".search-kbd")?.textContent).toBe("/");
    const closeBtn = modal.querySelector<HTMLButtonElement>(".cmd-close")!;
    expect(closeBtn.getAttribute("aria-label")).toBe(closeLabel);
    expect(closeBtn.getAttribute("title")).toBe(closeLabel);
    expect(closeBtn.textContent?.trim()).toBe("Esc");
    expect(closeBtn.querySelector("svg")).toBeNull();

    // Filled state: hides / hint, shows Clear text button + separator + Esc button, zero X svgs.
    await act(async () => {
      setInputValue(input, "needle");
    });
    expect(modal.querySelector(".search-kbd")).toBeNull();
    const clearBtn = modal.querySelector<HTMLButtonElement>(".search-clear")!;
    expect(clearBtn.getAttribute("aria-label")).toBe(clearLabel);
    expect(clearBtn.textContent?.trim()).toBe(clearText);
    expect(clearBtn.querySelector("svg")).toBeNull();
    const sep = modal.querySelector<HTMLElement>(".cmd-head-sep");
    expect(sep).not.toBeNull();
    expect(sep?.getAttribute("aria-hidden")).toBe("true");
    expect(clearBtn.compareDocumentPosition(sep!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sep!.compareDocumentPosition(closeBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Focusable order invariant: input.search stays the first focusable element inside .cmd-modal.
    const focusable = [...modal.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )];
    expect(focusable[0]).toBe(input);

    // Clicking Clear empties the input, keeps the modal open, and returns focus to input.
    await act(async () => {
      clearBtn.click();
    });
    expect(input.value).toBe("");
    expect(host.querySelector(".cmd-modal")).not.toBeNull();
    expect(document.activeElement).toBe(input);

    // Refill and click Esc close button: closes immediately in one click.
    await act(async () => {
      setInputValue(input, "another");
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".cmd-close")!.click();
    });
    expect(host.querySelector(".cmd-modal")).toBeNull();
  });

  it("hides the / shortcut hint and orphaned separator when singleKeyEnabled is false", async () => {
    const host = await mountHarness({ singleKeyEnabled: false });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".hz-search")!.click();
    });
    expect(host.querySelector(".search-kbd")).toBeNull();
    expect(host.querySelector(".search-clear")).toBeNull();
    expect(host.querySelector(".cmd-head-sep")).toBeNull();
    expect(host.querySelector(".cmd-close")?.textContent?.trim()).toBe("Esc");
  });
});
