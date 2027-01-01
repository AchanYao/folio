// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { createExtensionRegistry, invokeExtensionAction } from "../client/src/features/plugins/registry.js";
import { adaptLegacyPaseoPlugin, registerLegacyPaseoPlugin } from "../client/src/features/plugins/legacy-adapter.js";
import { ExtensionRegistryProvider, ThreadSlotContextProvider } from "../client/src/features/plugins/slot-context.js";
import {
  DeckBandSlot,
  HorizonStatusSlot,
  ReviewOverlayExtensionPane,
  SelectionActionExtensionButtons,
  ThreadInlineCardSlot,
  useExtensionCommands,
} from "../client/src/features/plugins/slot-hosts.js";
import { CommentSelectionBar } from "../client/src/views/detail/comment-selection-bar.js";
import { ManageExtensionsSection } from "../client/src/features/plugins/manage-extensions-section.js";

let root: Root | undefined;

function stubMatchMedia(desktop: boolean) {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query.includes("max-width: 960px") ? !desktop : desktop,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

async function renderNode(node: React.ReactNode) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
  return host;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sampleEntry = {
  seq: 1,
  kind: "assistant" as const,
  text: "Hello world",
  timestamp: "2026-12-31T00:00:00.000Z",
};

describe("5-slot frontend extension registry", () => {
  it("renders zero DOM across all 5 slots and ManageExtensionsSection when no extensions are registered", async () => {
    stubMatchMedia(true);
    const registry = createExtensionRegistry();
    const host = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <ThreadSlotContextProvider taskId="tsk_1">
          <div data-testid="wrapper">
            <HorizonStatusSlot />
            <DeckBandSlot />
            <ThreadInlineCardSlot surface="task-sheet" entry={sampleEntry} role="active" />
            <ReviewOverlayExtensionPane
              tabId="ext:missing"
              context={{ taskId: "tsk_1", stageRunId: "run_1", connectionName: "Local", cwdDisplay: "/repo", branch: "main", isWorktree: false }}
            />
            <SelectionActionExtensionButtons surface="task-sheet" commentId={null} text="hello" hasNativeActions={false} />
            <ManageExtensionsSection onClose={() => undefined} />
          </div>
        </ThreadSlotContextProvider>
      </ExtensionRegistryProvider>,
    );
    expect(host.querySelector('[data-testid="wrapper"]')?.innerHTML).toBe("");
  });

  it("enforces horizon cap 2 on desktop and cap 1 on narrow, overflowing extras to Manage & commands", async () => {
    const registry = createExtensionRegistry();
    const clicked: string[] = [];
    registry.register({
      items: [
        { slot: "horizon.status", id: "c", pluginId: "p3", label: "Third", priority: 30, onClick: () => { clicked.push("c"); } },
        { slot: "horizon.status", id: "a", pluginId: "p1", label: "First", value: "68%", tone: "success", priority: 10 },
        { slot: "horizon.status", id: "b", pluginId: "p2", label: "Second", priority: 20, onClick: () => { clicked.push("b"); } },
      ],
    });

    let latestCommands: ReturnType<typeof useExtensionCommands> = [];
    function CommandProbe() {
      latestCommands = useExtensionCommands();
      return null;
    }

    stubMatchMedia(true);
    const hostDesktop = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <HorizonStatusSlot />
        <ManageExtensionsSection onClose={() => undefined} />
        <CommandProbe />
      </ExtensionRegistryProvider>,
    );
    expect(hostDesktop.querySelectorAll(".ext-horizon-pill")).toHaveLength(2);
    expect(hostDesktop.querySelectorAll(".ext-horizon-pill")[0]?.textContent).toContain("First 68%");
    expect(hostDesktop.querySelectorAll(".ext-horizon-pill")[1]?.textContent).toContain("Second");
    // Overflow item appears in Manage drawer & commands, without any .manage-item[aria-label]
    expect(hostDesktop.querySelectorAll(".manage-item[aria-label]")).toHaveLength(0);
    expect(hostDesktop.querySelector(".manage-ext-section")?.textContent).toContain("Third");
    expect(latestCommands.map((cmd) => cmd.id)).toEqual(["ext-horizon:c"]);

    await act(async () => root?.unmount());
    root = undefined;
    document.body.replaceChildren();

    stubMatchMedia(false);
    const hostNarrow = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <HorizonStatusSlot />
        <CommandProbe />
      </ExtensionRegistryProvider>,
    );
    expect(hostNarrow.querySelectorAll(".ext-horizon-pill")).toHaveLength(1);
    expect(latestCommands.map((cmd) => cmd.id)).toEqual(["ext-horizon:b", "ext-horizon:c"]);
  });

  it("isolates crashing extensions with ErrorBoundary and recovers on retry without affecting siblings", async () => {
    stubMatchMedia(true);
    const spyErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registry = createExtensionRegistry();
    let shouldThrow = true;
    registry.register({
      items: [
        { slot: "deck.band", id: "ok", pluginId: "p-ok", title: "Healthy", render: () => <div data-testid="healthy">OK</div> },
        {
          slot: "deck.band",
          id: "bad",
          pluginId: "p-bad",
          title: "BrokenWidget",
          render: () => {
            if (shouldThrow) throw new Error("boom");
            return <div data-testid="recovered">Recovered</div>;
          },
        },
      ],
    });

    const host = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <DeckBandSlot />
        <ManageExtensionsSection onClose={() => undefined} />
      </ExtensionRegistryProvider>,
    );
    expect(host.querySelector('[data-testid="healthy"]')?.textContent).toBe("OK");
    expect(host.querySelector(".ext-fault-card")?.textContent).toContain("BrokenWidget");
    expect(registry.getSnapshot().faults).toHaveLength(1);

    shouldThrow = false;
    const retryBtn = host.querySelector<HTMLButtonElement>(".ext-fault-card button")!;
    await act(async () => retryBtn.click());
    expect(host.querySelector('[data-testid="recovered"]')?.textContent).toBe("Recovered");
    expect(registry.getSnapshot().faults).toHaveLength(0);
    spyErr.mockRestore();
  });

  it("maps legacy Paseo declarations across slots and suppresses native Folio/Canvas overlaps & unknown kinds", async () => {
    stubMatchMedia(true);
    const registry = createExtensionRegistry();
    const ran: string[] = [];
    const adapted = adaptLegacyPaseoPlugin({
      pluginId: "ext-tools",
      contributions: [
        { kind: "headerButton", id: "hb1", label: "Pulse" },
        { kind: "timelineItem", id: "tl1", title: "Timeline", render: () => <span>Card</span> },
        { kind: "codeBlockRenderer", id: "cb1", title: "Mermaid", render: () => <span>Diagram</span> },
        { kind: "workspacePanel", id: "wp1", label: "Inspector", render: () => <span>Panel</span> },
        { kind: "chatSelectionAction", id: "cs1", label: "Save note", onAction: () => { ran.push("sel"); } },
        { kind: "sidebarView", id: "sv1", label: "Metrics", onRun: () => { ran.push("sv"); } },
        { kind: "command", id: "cm1", label: "Ping", onRun: () => { ran.push("cm"); } },
        { kind: "futureUnknownKind", id: "unk1" },
      ],
    });
    expect(adapted.items?.map((item) => item.slot)).toEqual([
      "horizon.status",
      "thread.inlineCard",
      "thread.inlineCard",
      "sheet.reviewOverlay",
      "selection.action",
    ]);
    expect(adapted.commands?.map((c) => c.id)).toEqual(["sv1", "cm1"]);
    expect(adapted.suppressed).toEqual([
      { id: "unk1", pluginId: "ext-tools", legacyKind: "futureUnknownKind", reason: "unsupported_legacy_kind", detail: "futureUnknownKind" },
    ]);

    registerLegacyPaseoPlugin({
      pluginId: "paseo-folio-legacy",
      contributions: [{ kind: "sidebarView", id: "tasks", label: "Old Tasks", onRun: () => undefined }],
    }, registry);
    registerLegacyPaseoPlugin({
      pluginId: "paseo-canvas-legacy",
      contributions: [{ kind: "workspacePanel", id: "board", label: "Old Canvas", render: () => <div /> }],
    }, registry);

    const snap = registry.getSnapshot();
    expect(snap.slots["sheet.reviewOverlay"]).toHaveLength(0);
    expect(snap.commands).toHaveLength(0);
    expect(snap.suppressed.map((s) => s.reason)).toEqual(["native_folio_overlap", "native_canvas_overlap"]);

    // Verify ThreadInlineCardSlot does not render when surface is omitted (side-chat / compare guard)
    registry.register(adapted);
    const host = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <div data-testid="no-surface">
          <ThreadInlineCardSlot entry={sampleEntry} role="active" />
        </div>
        <div data-testid="with-surface">
          <ThreadInlineCardSlot surface="task-sheet" entry={sampleEntry} role="active" />
        </div>
      </ExtensionRegistryProvider>,
    );
    expect(host.querySelector('[data-testid="no-surface"]')?.innerHTML).toBe("");
    expect(host.querySelectorAll('[data-testid="with-surface"] .ext-thread-card')).toHaveLength(2);

    // Non-render action failures are caught and recorded without throwing
    await act(async () => {
      invokeExtensionAction(registry, { pluginId: "ext-tools", itemId: "cm1", slot: "command" }, () => {
        throw new Error("action boom");
      });
    });
    expect(registry.getSnapshot().faults.some((f) => f.message === "action boom")).toBe(true);
  });

  it("B1: selection.action matches() throwing does not cause infinite re-render loop and keeps slot array identity", async () => {
    stubMatchMedia(true);
    const registry = createExtensionRegistry();
    let matchCalls = 0;
    registry.register({
      items: [{
        slot: "selection.action",
        id: "broken-match",
        pluginId: "p-sel",
        label: "Bad",
        matches: () => {
          matchCalls += 1;
          throw new Error("match failed");
        },
        onAction: () => undefined,
      }],
    });
    const beforeSlots = registry.getSnapshot().slots["selection.action"];

    await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <SelectionActionExtensionButtons surface="task-sheet" commentId={null} text="hello" hasNativeActions={false} />
      </ExtensionRegistryProvider>,
    );
    await act(async () => { await Promise.resolve(); });

    expect(matchCalls).toBeLessThan(5);
    expect(registry.getSnapshot().slots["selection.action"]).toBe(beforeSlots);
    expect(registry.getSnapshot().faults).toHaveLength(1);
    expect(registry.getSnapshot().faults[0]?.message).toBe("match failed");
  });

  it("B2: ManageExtensionsSection retry resets ThreadInlineCardSlot and ReviewOverlayExtensionPane boundaries", async () => {
    stubMatchMedia(true);
    const spyErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registry = createExtensionRegistry();
    let failThread = true;
    let failOverlay = true;
    registry.register({
      items: [
        {
          slot: "thread.inlineCard",
          id: "tl-crash",
          pluginId: "p-tl",
          title: "ThreadExt",
          render: () => {
            if (failThread) throw new Error("tl boom");
            return <div data-testid="tl-ok">TL OK</div>;
          },
        },
        {
          slot: "sheet.reviewOverlay",
          id: "ov-crash",
          pluginId: "p-ov",
          label: "OverlayExt",
          render: () => {
            if (failOverlay) throw new Error("ov boom");
            return <div data-testid="ov-ok">OV OK</div>;
          },
        },
      ],
    });

    const host = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <ThreadSlotContextProvider taskId="tsk_1">
          <ThreadInlineCardSlot surface="task-sheet" entry={sampleEntry} role="active" />
          <ReviewOverlayExtensionPane
            tabId="ext:ov-crash"
            context={{ taskId: "tsk_1", stageRunId: "run_1", connectionName: "Local", cwdDisplay: "/repo", branch: "main", isWorktree: false }}
          />
          <ManageExtensionsSection onClose={() => undefined} />
        </ThreadSlotContextProvider>
      </ExtensionRegistryProvider>,
    );
    expect(host.querySelectorAll(".ext-fault-card")).toHaveLength(2);

    failThread = false;
    failOverlay = false;
    const retryButtons = [...host.querySelectorAll<HTMLButtonElement>(".manage-ext-retry")];
    expect(retryButtons).toHaveLength(2);
    for (const btn of retryButtons) {
      await act(async () => btn.click());
    }
    expect(host.querySelector('[data-testid="tl-ok"]')?.textContent).toBe("TL OK");
    expect(host.querySelector('[data-testid="ov-ok"]')?.textContent).toBe("OV OK");
    expect(registry.getSnapshot().faults).toHaveLength(0);
    spyErr.mockRestore();
  });

  it("B3 & I1: omits empty slot wrappers when unmatched/null and ignores side-chat selections", async () => {
    stubMatchMedia(true);
    const registry = createExtensionRegistry();
    registry.register({
      items: [
        {
          slot: "thread.inlineCard",
          id: "never-match",
          pluginId: "p-1",
          matches: () => false,
          render: () => <span>Never</span>,
        },
        {
          slot: "thread.inlineCard",
          id: "returns-null",
          pluginId: "p-2",
          matches: (ctx) => ctx.entry.text === "null-test",
          render: () => null,
        },
        {
          slot: "selection.action",
          id: "sel-strict",
          pluginId: "p-3",
          label: "OnlySecretWord",
          matches: (ctx) => ctx.text.includes("MAGIC"),
          onAction: () => undefined,
        },
      ],
    });

    const host = await renderNode(
      <ExtensionRegistryProvider registry={registry}>
        <div data-testid="unmatched-thread">
          <ThreadInlineCardSlot surface="task-sheet" entry={sampleEntry} role="active" />
        </div>
        <div data-testid="null-thread">
          <ThreadInlineCardSlot surface="task-sheet" entry={{ ...sampleEntry, text: "null-test" }} role="active" />
        </div>
        <article className="sheet-chat-entry" data-kind="assistant">
          <div className="activity-markdown"><p id="normal-p">ordinary text</p></div>
        </article>
        <div className="sc-pane">
          <article className="sheet-chat-entry" data-kind="assistant">
            <div className="activity-markdown"><p id="sidechat-p">MAGIC in sidechat</p></div>
          </article>
        </div>
        <CommentSelectionBar enabled resetKey="k1" surface="workspace-sheet" />
      </ExtensionRegistryProvider>,
    );

    // Unmatched thread entry produces zero slot DOM
    expect(host.querySelector('[data-testid="unmatched-thread"]')?.innerHTML).toBe("");
    // Null-returning render produces no bordered .ext-thread-card
    expect(host.querySelectorAll('[data-testid="null-thread"] .ext-thread-card')).toHaveLength(0);

    // Select ordinary text (matches() -> false) => NO empty .comment-selection-bar portal
    const normalNode = host.querySelector("#normal-p")!.firstChild!;
    const range1 = document.createRange();
    range1.setStart(normalNode, 0);
    range1.setEnd(normalNode, 8);
    range1.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 40, right: 140, width: 100, height: 20, x: 40, y: 100, toJSON: () => ({}) });
    const sel = window.getSelection()!;
    await act(async () => {
      sel.removeAllRanges();
      sel.addRange(range1);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.querySelector(".comment-selection-bar")).toBeNull();

    // Select MAGIC inside .sc-pane => ignored by main-sheet selection bar
    const scNode = host.querySelector("#sidechat-p")!.firstChild!;
    const range2 = document.createRange();
    range2.setStart(scNode, 0);
    range2.setEnd(scNode, 5);
    range2.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 40, right: 140, width: 100, height: 20, x: 40, y: 100, toJSON: () => ({}) });
    await act(async () => {
      sel.removeAllRanges();
      sel.addRange(range2);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.querySelector(".comment-selection-bar")).toBeNull();
  });
});
