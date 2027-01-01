import { useSyncExternalStore } from "react";
import type {
  DeckBandExtension,
  ExtensionCommandItem,
  ExtensionFaultRecord,
  ExtensionRegistrationBundle,
  ExtensionRegistrySnapshot,
  ExtensionSlotId,
  ExtensionSlowRenderRecord,
  HorizonStatusExtension,
  ReviewOverlayExtension,
  SelectionActionExtension,
  SlotExtensionItem,
  SlotExtensionMap,
  SuppressedExtensionRecord,
  ThreadInlineCardExtension,
} from "./types";

type StoredItem<T extends { id: string; priority?: number }> = {
  item: T;
  seq: number;
  registrationId: number;
};

type StoredSuppressed = {
  record: SuppressedExtensionRecord;
  seq: number;
  registrationId: number;
};

function compareStored<T extends { id: string; priority?: number }>(
  left: StoredItem<T>,
  right: StoredItem<T>,
): number {
  const lp = left.item.priority ?? 100;
  const rp = right.item.priority ?? 100;
  if (lp !== rp) return lp - rp;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.item.id.localeCompare(right.item.id);
}

export function faultKey(slot: ExtensionSlotId | "command", pluginId: string, itemId: string): string {
  return `${slot}:${pluginId}:${itemId}`;
}

export class ExtensionRegistry {
  private seq = 0;
  private regSeq = 0;
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private readonly items = new Map<string, StoredItem<SlotExtensionItem>>();
  private readonly commands = new Map<string, StoredItem<ExtensionCommandItem>>();
  private readonly suppressed: StoredSuppressed[] = [];
  private readonly faults = new Map<string, ExtensionFaultRecord>();
  private readonly slowRenders = new Map<string, ExtensionSlowRenderRecord>();
  private readonly retryNonces = new Map<string, number>();
  private slotsCache: ExtensionRegistrySnapshot["slots"] | null = null;
  private commandsCache: readonly ExtensionCommandItem[] | null = null;
  private snapshotCache: ExtensionRegistrySnapshot | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ExtensionRegistrySnapshot => {
    if (this.snapshotCache) return this.snapshotCache;
    if (!this.slotsCache) {
      const horizon: StoredItem<HorizonStatusExtension>[] = [];
      const deck: StoredItem<DeckBandExtension>[] = [];
      const thread: StoredItem<ThreadInlineCardExtension>[] = [];
      const overlay: StoredItem<ReviewOverlayExtension>[] = [];
      const selection: StoredItem<SelectionActionExtension>[] = [];
      for (const stored of this.items.values()) {
        switch (stored.item.slot) {
          case "horizon.status":
            horizon.push(stored as StoredItem<HorizonStatusExtension>);
            break;
          case "deck.band":
            deck.push(stored as StoredItem<DeckBandExtension>);
            break;
          case "thread.inlineCard":
            thread.push(stored as StoredItem<ThreadInlineCardExtension>);
            break;
          case "sheet.reviewOverlay":
            overlay.push(stored as StoredItem<ReviewOverlayExtension>);
            break;
          case "selection.action":
            selection.push(stored as StoredItem<SelectionActionExtension>);
            break;
        }
      }
      this.slotsCache = {
        "horizon.status": horizon.sort(compareStored).map((s) => s.item),
        "deck.band": deck.sort(compareStored).map((s) => s.item),
        "thread.inlineCard": thread.sort(compareStored).map((s) => s.item),
        "sheet.reviewOverlay": overlay.sort(compareStored).map((s) => s.item),
        "selection.action": selection.sort(compareStored).map((s) => s.item),
      };
    }
    if (!this.commandsCache) {
      this.commandsCache = [...this.commands.values()].sort(compareStored).map((s) => s.item);
    }
    this.snapshotCache = {
      version: this.version,
      slots: this.slotsCache,
      commands: this.commandsCache,
      suppressed: this.suppressed.map((entry) => entry.record),
      faults: [...this.faults.values()].sort((a, b) => a.key.localeCompare(b.key)),
      slowRenders: [...this.slowRenders.values()].sort((a, b) => a.key.localeCompare(b.key)),
      retryNonces: Object.fromEntries(this.retryNonces),
    };
    return this.snapshotCache;
  };

  register(bundle: ExtensionRegistrationBundle): () => void {
    const registrationId = ++this.regSeq;
    const addedItemKeys: string[] = [];
    const addedCommandKeys: string[] = [];

    for (const item of bundle.items ?? []) {
      const key = `${item.slot}:${item.id}`;
      if (this.items.has(key)) {
        this.suppressed.push({
          record: {
            id: item.id,
            pluginId: item.pluginId,
            legacyKind: item.legacyKind,
            reason: "duplicate_id",
            detail: item.slot,
          },
          seq: ++this.seq,
          registrationId,
        });
        continue;
      }
      this.items.set(key, { item, seq: ++this.seq, registrationId });
      addedItemKeys.push(key);
    }

    for (const cmd of bundle.commands ?? []) {
      const key = `cmd:${cmd.id}`;
      if (this.commands.has(key)) {
        this.suppressed.push({
          record: {
            id: cmd.id,
            pluginId: cmd.pluginId,
            legacyKind: cmd.legacyKind,
            reason: "duplicate_id",
            detail: "command",
          },
          seq: ++this.seq,
          registrationId,
        });
        continue;
      }
      this.commands.set(key, { item: cmd, seq: ++this.seq, registrationId });
      addedCommandKeys.push(key);
    }

    for (const record of bundle.suppressed ?? []) {
      this.suppressed.push({ record, seq: ++this.seq, registrationId });
    }

    this.slotsCache = null;
    this.commandsCache = null;
    this.bump();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      for (const key of addedItemKeys) {
        const stored = this.items.get(key);
        if (stored?.registrationId === registrationId) {
          this.items.delete(key);
          this.faults.delete(faultKey(stored.item.slot, stored.item.pluginId, stored.item.id));
          this.slowRenders.delete(faultKey(stored.item.slot, stored.item.pluginId, stored.item.id));
        }
      }
      for (const key of addedCommandKeys) {
        const stored = this.commands.get(key);
        if (stored?.registrationId === registrationId) {
          this.commands.delete(key);
          this.faults.delete(faultKey("command", stored.item.pluginId, stored.item.id));
        }
      }
      for (let i = this.suppressed.length - 1; i >= 0; i--) {
        if (this.suppressed[i]!.registrationId === registrationId) {
          this.suppressed.splice(i, 1);
        }
      }
      this.slotsCache = null;
      this.commandsCache = null;
      this.bump();
    };
  }

  reportFault(input: {
    pluginId: string;
    itemId: string;
    slot: ExtensionSlotId | "command";
    error: unknown;
  }): void {
    const key = faultKey(input.slot, input.pluginId, input.itemId);
    const existing = this.faults.get(key);
    const rawMessage = input.error instanceof Error ? input.error.message : String(input.error ?? "Extension error");
    const message = rawMessage.trim().slice(0, 200) || "Extension error";
    this.faults.set(key, {
      key,
      pluginId: input.pluginId,
      itemId: input.itemId,
      slot: input.slot,
      message,
      occurredAt: Date.now(),
      retryCount: existing ? existing.retryCount + 1 : 0,
    });
    this.bump();
  }

  clearFault(key: string): void {
    const existed = this.faults.delete(key);
    if (!existed) return;
    this.retryNonces.set(key, (this.retryNonces.get(key) ?? 0) + 1);
    this.bump();
  }

  reportSlowRender(input: {
    pluginId: string;
    itemId: string;
    slot: ExtensionSlotId;
    durationMs: number;
  }): void {
    const key = faultKey(input.slot, input.pluginId, input.itemId);
    const prev = this.slowRenders.get(key);
    if (prev && Math.abs(prev.durationMs - input.durationMs) < 5) return;
    this.slowRenders.set(key, {
      key,
      pluginId: input.pluginId,
      itemId: input.itemId,
      slot: input.slot,
      durationMs: Math.round(input.durationMs),
      occurredAt: Date.now(),
    });
    this.bump();
  }

  reset(): void {
    this.items.clear();
    this.commands.clear();
    this.suppressed.length = 0;
    this.faults.clear();
    this.slowRenders.clear();
    this.retryNonces.clear();
    this.slotsCache = null;
    this.commandsCache = null;
    this.bump();
  }

  private bump(): void {
    this.version += 1;
    this.snapshotCache = null;
    for (const listener of this.listeners) listener();
  }
}

export function createExtensionRegistry(): ExtensionRegistry {
  return new ExtensionRegistry();
}

export const extensionRegistry = createExtensionRegistry();

export function invokeExtensionAction(
  registry: ExtensionRegistry,
  meta: { pluginId: string; itemId: string; slot: ExtensionSlotId | "command" },
  fn: () => void | Promise<void>,
): void {
  const key = faultKey(meta.slot, meta.pluginId, meta.itemId);
  try {
    const result = fn();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<unknown>).then(
        () => { registry.clearFault(key); },
        (error: unknown) => { registry.reportFault({ ...meta, error }); },
      );
    } else {
      registry.clearFault(key);
    }
  } catch (error: unknown) {
    registry.reportFault({ ...meta, error });
  }
}

export function useExtensionSnapshot(registry: ExtensionRegistry = extensionRegistry): ExtensionRegistrySnapshot {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
}

export function useSlotItems<S extends ExtensionSlotId>(
  slot: S,
  registry: ExtensionRegistry = extensionRegistry,
): readonly SlotExtensionMap[S][] {
  const snapshot = useExtensionSnapshot(registry);
  return snapshot.slots[slot];
}
