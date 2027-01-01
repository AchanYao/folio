import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatEntry } from "@shared/dto/stage-chat";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { ExtensionErrorBoundary, TimedExtensionRender } from "./error-boundary";
import { faultKey, invokeExtensionAction, useExtensionSnapshot, useSlotItems } from "./registry";
import { useExtensionRegistry, useThreadSlotContext } from "./slot-context";
import type {
  ExtensionSurface,
  HorizonStatusExtension,
  ReviewOverlayContext,
  ReviewOverlayExtension,
  SelectionActionContext,
  SelectionActionExtension,
  ThreadInlineCardContext,
  ThreadInlineCardExtension,
} from "./types";

export const HORIZON_CAP_DESKTOP = 2;
export const HORIZON_CAP_NARROW = 1;

export type ExtensionPaletteCommand = {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  onRun: () => void;
};

const NARROW_HORIZON_QUERY = "(max-width: 960px)";

function readIsNarrowHorizon(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(NARROW_HORIZON_QUERY).matches;
  }
  return window.innerWidth <= 960;
}

export function useHorizonCap(active = true): number {
  const [narrow, setNarrow] = useState(() => (active ? readIsNarrowHorizon() : false));
  useEffect(() => {
    if (!active || typeof window === "undefined") {
      setNarrow(false);
      return;
    }
    if (typeof window.matchMedia === "function") {
      const mql = window.matchMedia(NARROW_HORIZON_QUERY);
      const sync = () => setNarrow(mql.matches);
      sync();
      mql.addEventListener("change", sync);
      return () => mql.removeEventListener("change", sync);
    }
    const sync = () => setNarrow(window.innerWidth <= 960);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [active]);
  return narrow ? HORIZON_CAP_NARROW : HORIZON_CAP_DESKTOP;
}

function HorizonItemBody({ item }: { item: HorizonStatusExtension }) {
  const registry = useExtensionRegistry();
  if (item.render) {
    return (
      <TimedExtensionRender
        registry={registry}
        pluginId={item.pluginId}
        itemId={item.id}
        slot="horizon.status"
        render={item.render}
      />
    );
  }
  const tone = item.tone ?? "neutral";
  const content = (
    <>
      <i className={`dot ${tone}`} aria-hidden="true" />
      <span className="truncate">{item.value ? `${item.label} ${item.value}` : item.label}</span>
    </>
  );
  if (item.onClick) {
    return (
      <button
        type="button"
        className="ext-horizon-pill"
        data-slot-id="horizon.status"
        data-tone={tone}
        title={item.value ? `${item.label} ${item.value}` : item.label}
        onClick={() => invokeExtensionAction(
          registry,
          { pluginId: item.pluginId, itemId: item.id, slot: "horizon.status" },
          item.onClick!,
        )}
      >
        {content}
      </button>
    );
  }
  return (
    <span className="ext-horizon-pill" data-slot-id="horizon.status" data-tone={tone}>
      {content}
    </span>
  );
}

export function HorizonStatusSlot() {
  const registry = useExtensionRegistry();
  const snapshot = useExtensionSnapshot(registry);
  const items = snapshot.slots["horizon.status"];
  const cap = useHorizonCap(items.length > 1);
  if (items.length === 0) return null;
  const visible = items.slice(0, cap);
  return (
    <div className="ext-horizon-slot" data-slot-id="horizon.status">
      {visible.map((item) => (
        <ExtensionErrorBoundary
          key={item.id}
          registry={registry}
          pluginId={item.pluginId}
          itemId={item.id}
          slot="horizon.status"
          label={item.label}
          retryNonce={snapshot.retryNonces[faultKey("horizon.status", item.pluginId, item.id)] ?? 0}
          compact
        >
          <HorizonItemBody item={item} />
        </ExtensionErrorBoundary>
      ))}
    </div>
  );
}

export function DeckBandSlot() {
  const t = useTranslator();
  const registry = useExtensionRegistry();
  const snapshot = useExtensionSnapshot(registry);
  const items = snapshot.slots["deck.band"];
  if (items.length === 0) return null;
  return (
    <section className="band ext-deck-band" data-slot-id="deck.band" aria-label={t("extDeckBandTitle")}>
      <div className="band-head">
        <div className="band-title-group">
          <h2>{t("extDeckBandTitle")}</h2>
          <span className="meta">{items.length}</span>
        </div>
      </div>
      <div className="ext-deck-tray">
        {items.map((item) => (
          <div key={item.id} className="ext-deck-item" data-slot-id="deck.band">
            <ExtensionErrorBoundary
              registry={registry}
              pluginId={item.pluginId}
              itemId={item.id}
              slot="deck.band"
              label={item.title}
              retryNonce={snapshot.retryNonces[faultKey("deck.band", item.pluginId, item.id)] ?? 0}
            >
              <div className="ext-deck-card">
                <TimedExtensionRender
                  registry={registry}
                  pluginId={item.pluginId}
                  itemId={item.id}
                  slot="deck.band"
                  render={item.render}
                />
              </div>
            </ExtensionErrorBoundary>
          </div>
        ))}
      </div>
    </section>
  );
}

function ThreadCardBody({
  item,
  context,
  matchError,
}: {
  item: ThreadInlineCardExtension;
  context: ThreadInlineCardContext;
  matchError?: unknown;
}): ReactNode {
  const registry = useExtensionRegistry();
  if (matchError !== undefined) throw matchError;
  const rendered = (
    <TimedExtensionRender
      registry={registry}
      pluginId={item.pluginId}
      itemId={item.id}
      slot="thread.inlineCard"
      render={() => {
        const output = item.render(context);
        if (output === null || output === undefined || output === false) return null;
        return <div className="ext-thread-card" data-slot-id="thread.inlineCard">{output}</div>;
      }}
    />
  );
  return rendered;
}

export function ThreadInlineCardSlot({
  surface,
  entry,
  role,
}: {
  surface?: ExtensionSurface;
  entry: ChatEntry;
  role: "active" | "late" | "unproven";
}) {
  const registry = useExtensionRegistry();
  const threadCtx = useThreadSlotContext();
  const snapshot = useExtensionSnapshot(registry);
  const items = snapshot.slots["thread.inlineCard"];
  if (!surface || items.length === 0) return null;
  const context: ThreadInlineCardContext = {
    ...threadCtx,
    surface,
    entry,
    role,
  };
  const activeEntries: Array<{ item: ThreadInlineCardExtension; matchError?: unknown }> = [];
  for (const item of items) {
    if (!item.matches) {
      activeEntries.push({ item });
      continue;
    }
    try {
      if (item.matches(context)) activeEntries.push({ item });
    } catch (error) {
      activeEntries.push({ item, matchError: error });
    }
  }
  if (activeEntries.length === 0) return null;
  return (
    <div className="ext-thread-slot" data-slot-id="thread.inlineCard">
      {activeEntries.map(({ item, matchError }) => (
        <ExtensionErrorBoundary
          key={item.id}
          registry={registry}
          pluginId={item.pluginId}
          itemId={item.id}
          slot="thread.inlineCard"
          label={item.title ?? item.id}
          retryNonce={snapshot.retryNonces[faultKey("thread.inlineCard", item.pluginId, item.id)] ?? 0}
        >
          <ThreadCardBody item={item} context={context} matchError={matchError} />
        </ExtensionErrorBoundary>
      ))}
    </div>
  );
}

export function reviewOverlayTabId(itemId: string): `ext:${string}` {
  return `ext:${itemId}`;
}

export function useReviewOverlayExtensions(): readonly ReviewOverlayExtension[] {
  const registry = useExtensionRegistry();
  return useSlotItems("sheet.reviewOverlay", registry);
}

export function ReviewOverlayExtensionPane({
  tabId,
  context,
}: {
  tabId: string;
  context: ReviewOverlayContext;
}) {
  const registry = useExtensionRegistry();
  const snapshot = useExtensionSnapshot(registry);
  const items = snapshot.slots["sheet.reviewOverlay"];
  const item = items.find((entry) => reviewOverlayTabId(entry.id) === tabId) ?? null;
  if (!item) return null;
  return (
    <div className="ext-overlay-pane" data-slot-id="sheet.reviewOverlay">
      <ExtensionErrorBoundary
        key={item.id}
        registry={registry}
        pluginId={item.pluginId}
        itemId={item.id}
        slot="sheet.reviewOverlay"
        label={item.label}
        retryNonce={snapshot.retryNonces[faultKey("sheet.reviewOverlay", item.pluginId, item.id)] ?? 0}
      >
        <TimedExtensionRender
          registry={registry}
          pluginId={item.pluginId}
          itemId={item.id}
          slot="sheet.reviewOverlay"
          render={() => item.render(context)}
        />
      </ExtensionErrorBoundary>
    </div>
  );
}

export function useHasSelectionActionExtensions(): boolean {
  const registry = useExtensionRegistry();
  return useSlotItems("selection.action", registry).length > 0;
}

export function useMatchingSelectionActionExtensions(input: {
  surface: ExtensionSurface;
  commentId: string | null;
  text: string;
  enabled: boolean;
}): {
  matched: readonly SelectionActionExtension[];
  context: SelectionActionContext;
} {
  const registry = useExtensionRegistry();
  const threadCtx = useThreadSlotContext();
  const items = useSlotItems("selection.action", registry);
  const reportedRef = useRef<Set<string>>(new Set());

  const context = useMemo<SelectionActionContext>(() => ({
    ...threadCtx,
    surface: input.surface,
    commentId: input.commentId,
    text: input.text,
  }), [threadCtx, input.surface, input.commentId, input.text]);

  useEffect(() => {
    reportedRef.current.clear();
  }, [items, context]);

  const { matched, errors } = useMemo(() => {
    if (!input.enabled || items.length === 0) {
      return { matched: [] as SelectionActionExtension[], errors: [] as Array<{ item: SelectionActionExtension; error: unknown }> };
    }
    const out: SelectionActionExtension[] = [];
    const failed: Array<{ item: SelectionActionExtension; error: unknown }> = [];
    for (const item of items) {
      if (!item.matches) {
        out.push(item);
        continue;
      }
      try {
        if (item.matches(context)) out.push(item);
      } catch (error) {
        failed.push({ item, error });
      }
    }
    return { matched: out, errors: failed };
  }, [input.enabled, items, context]);

  useEffect(() => {
    for (const { item, error } of errors) {
      const key = faultKey("selection.action", item.pluginId, item.id);
      if (reportedRef.current.has(key)) continue;
      reportedRef.current.add(key);
      registry.reportFault({
        pluginId: item.pluginId,
        itemId: item.id,
        slot: "selection.action",
        error,
      });
    }
  }, [errors, registry]);

  return { matched, context };
}

export function SelectionActionExtensionButtons({
  surface,
  commentId,
  text,
  hasNativeActions,
  matched: precomputed,
  context: precomputedContext,
  onAfterAction,
}: {
  surface: ExtensionSurface;
  commentId: string | null;
  text: string;
  hasNativeActions: boolean;
  matched?: readonly SelectionActionExtension[];
  context?: SelectionActionContext;
  onAfterAction?: () => void;
}) {
  const registry = useExtensionRegistry();
  const computed = useMatchingSelectionActionExtensions({
    surface,
    commentId,
    text,
    enabled: precomputed === undefined,
  });
  const matched = precomputed ?? computed.matched;
  const context = precomputedContext ?? computed.context;

  if (matched.length === 0) return null;
  return (
    <>
      {hasNativeActions ? <span className="ext-selection-sep" aria-hidden="true" /> : null}
      {matched.map((item) => (
        <Button
          key={item.id}
          type="button"
          size="sm"
          variant="ghost"
          className="ext-selection-btn"
          data-slot-id="selection.action"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            invokeExtensionAction(
              registry,
              { pluginId: item.pluginId, itemId: item.id, slot: "selection.action" },
              () => item.onAction(context),
            );
            onAfterAction?.();
          }}
        >
          {item.label}
        </Button>
      ))}
    </>
  );
}

export function useExtensionCommands(): readonly ExtensionPaletteCommand[] {
  const registry = useExtensionRegistry();
  const snapshot = useExtensionSnapshot(registry);
  const cap = useHorizonCap(snapshot.slots["horizon.status"].length > 1);
  return useMemo(() => {
    const list: ExtensionPaletteCommand[] = [];
    for (const item of snapshot.slots["horizon.status"].slice(cap)) {
      if (!item.onClick) continue;
      list.push({
        id: `ext-horizon:${item.id}`,
        label: item.value ? `${item.label} (${item.value})` : item.label,
        description: item.pluginId,
        onRun: () => invokeExtensionAction(
          registry,
          { pluginId: item.pluginId, itemId: item.id, slot: "horizon.status" },
          item.onClick!,
        ),
      });
    }
    for (const cmd of snapshot.commands) {
      list.push({
        id: `ext-cmd:${cmd.id}`,
        label: cmd.label,
        description: cmd.description ?? cmd.pluginId,
        onRun: () => invokeExtensionAction(
          registry,
          { pluginId: cmd.pluginId, itemId: cmd.id, slot: "command" },
          cmd.onRun,
        ),
      });
    }
    return list;
  }, [snapshot, cap, registry]);
}
