// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShortcutsDialog } from "../client/src/features/shell/shortcuts-dialog.js";
import { isFindModShortcut, SheetFindBar, useSheetFind } from "../client/src/views/detail/sheet/sheet-find.js";
import { formatMarkdownQuote, SheetTurnActions } from "../client/src/views/detail/sheet/sheet-turn-actions.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(node));
  return host;
}

function FindHarness({ lines, modalOpen = false }: { lines: string[]; modalOpen?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const find = useSheetFind({
    enabled: true,
    containerRef: ref,
    contentVersion: lines.join("|"),
  });
  return (
    <div ref={ref}>
      <SheetFindBar controller={find} />
      {modalOpen ? <div role="dialog" aria-modal="true">modal</div> : null}
      {lines.map((line, idx) => (
        <article key={idx} className="sheet-chat-entry">
          <p>{line}</p>
        </article>
      ))}
    </div>
  );
}

describe("SheetFind (AC-7)", () => {
  it("matches platform primary find shortcut correctly", () => {
    const metaF = new KeyboardEvent("keydown", { key: "f", metaKey: true });
    const ctrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true });
    const shiftMetaF = new KeyboardEvent("keydown", { key: "f", metaKey: true, shiftKey: true });
    expect(isFindModShortcut(metaF, "apple")).toBe(true);
    expect(isFindModShortcut(ctrlF, "apple")).toBe(false);
    expect(isFindModShortcut(ctrlF, "other")).toBe(true);
    expect(isFindModShortcut(metaF, "other")).toBe(false);
    expect(isFindModShortcut(shiftMetaF, "apple")).toBe(false);
  });

  it("opens on Mod+F, counts matches, cycles, updates safely on streaming, and closes on Esc", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    try {
      const host = await mount(<FindHarness lines={["Alpha target", "Beta line", "Gamma target"]} />);
      expect(host.querySelector(".sheet-find-bar")).toBeNull();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }));
      });
      const input = host.querySelector<HTMLInputElement>(".sheet-find-input")!;
      expect(input).not.toBeNull();

      // Verify React-managed text nodes are untouched (no <mark> injected).
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setNativeValue.call(input, "target");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(host.querySelector("mark")).toBeNull();
      expect(host.querySelector(".sheet-find-count")?.textContent).toBe("1 / 2");

      // Next match via Enter.
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-count")?.textContent).toBe("2 / 2");

      // Streaming append updates match count without destroying DOM.
      await act(async () => {
        root?.render(<FindHarness lines={["Alpha target", "Beta line", "Gamma target", "Delta target"]} />);
      });
      expect(host.querySelector(".sheet-find-count")?.textContent).toBe("2 / 3");
      expect(host.querySelector("mark")).toBeNull();

      // Escape closes find bar and clears attributes.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).toBeNull();
      expect(host.querySelector("[data-sheet-find-hit]")).toBeNull();
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
    }
  });

  it("does not hijack Mod+F while a modal dialog is open", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    try {
      const host = await mount(<FindHarness lines={["Alpha"]} modalOpen />);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).toBeNull();
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
    }
  });

  it("uses CSS Custom Highlight API when available without mutating text nodes", async () => {
    const registry = new Map<string, unknown>();
    class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) { this.ranges = ranges; }
    }
    vi.stubGlobal("CSS", { highlights: registry });
    vi.stubGlobal("Highlight", FakeHighlight);

    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    try {
      const host = await mount(<FindHarness lines={["Hello world", "Another world"]} />);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }));
      });
      const input = host.querySelector<HTMLInputElement>(".sheet-find-input")!;
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setNativeValue.call(input, "world");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(registry.has("folio-sheet-find")).toBe(true);
      expect(registry.has("folio-sheet-find-active")).toBe(true);
      expect(host.querySelector("mark")).toBeNull();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      expect(registry.size).toBe(0);
    } finally {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
    }
  });

  it("lists the sheet find shortcut in ShortcutsDialog", async () => {
    await mount(
      <ShortcutsDialog
        open
        onOpenChange={() => undefined}
        platform="apple"
        singleKeyEnabled={false}
        onSingleKeyChange={() => undefined}
      />,
    );
    expect(document.body.textContent).toContain("在结晶纸面内查找");
  });

  it("yields Escape to Layer 3 (.comment-stage-options) and Layer 4 (.comment-selection-bar) and stops before Layer 6/8 (B2)", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const windowBubbleEsc = vi.fn();
    window.addEventListener("keydown", windowBubbleEsc);
    try {
      const host = await mount(<FindHarness lines={["Alpha target"]} />);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).not.toBeNull();

      // Layer 3 open: Escape must leave find bar open.
      const mentionPopover = document.body.appendChild(document.createElement("div"));
      mentionPopover.className = "comment-stage-options";
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).not.toBeNull();
      mentionPopover.remove();

      // Layer 4 open: Escape must leave find bar open.
      const selBar = document.body.appendChild(document.createElement("div"));
      selBar.className = "comment-selection-bar";
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).not.toBeNull();
      selBar.remove();

      // Now only find bar is open: Escape closes find bar and does NOT leak to window bubble (Layer 6/8).
      windowBubbleEsc.mockClear();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
      expect(host.querySelector(".sheet-find-bar")).toBeNull();
      expect(windowBubbleEsc).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowBubbleEsc);
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
    }
  });
});

describe("SheetTurnActions (AC-8)", () => {
  it("formats markdown quotes cleanly", () => {
    expect(formatMarkdownQuote("line 1\n\nline 2")).toBe("> line 1\n>\n> line 2");
    expect(formatMarkdownQuote("   ")).toBe("");
  });

  it("quotes markdown into callback, copies raw markdown, and hides Quote when readOnly", async () => {
    const onQuote = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    vi.useFakeTimers();

    const host = await mount(<SheetTurnActions markdown={"**Bold** text"} onQuote={onQuote} />);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons).toHaveLength(2);

    await act(async () => buttons[0]!.click());
    expect(onQuote).toHaveBeenCalledWith("**Bold** text");

    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("**Bold** text");
    expect(buttons[1]!.textContent).toContain("已复制");

    await act(async () => {
      root?.render(<SheetTurnActions markdown={"read only"} onQuote={onQuote} readOnly />);
    });
    expect(host.querySelectorAll("button")).toHaveLength(1);
  });
});
