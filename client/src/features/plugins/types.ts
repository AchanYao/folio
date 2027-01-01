import type { ReactNode } from "react";
import type { ChatEntry } from "@shared/dto/stage-chat";

export type ExtensionSlotId =
  | "horizon.status"
  | "deck.band"
  | "thread.inlineCard"
  | "sheet.reviewOverlay"
  | "selection.action";

export type ExtensionTone = "neutral" | "primary" | "warning" | "danger" | "success";

export type ExtensionSurface = "task-sheet" | "workspace-sheet";

export type ThreadSlotContextValue = {
  taskId: string | null;
  connectionId: string | null;
  workspaceId: string | null;
  agentId: string | null;
};

export type ThreadInlineCardContext = ThreadSlotContextValue & {
  surface: ExtensionSurface;
  entry: ChatEntry;
  role: "active" | "late" | "unproven";
};

export type ReviewOverlayContext = {
  taskId: string;
  stageRunId: string;
  connectionName: string;
  cwdDisplay: string | null;
  branch: string | null;
  isWorktree: boolean;
};

export type SelectionActionContext = ThreadSlotContextValue & {
  surface: ExtensionSurface;
  commentId: string | null;
  text: string;
};

type ExtensionBaseItem = {
  id: string;
  pluginId: string;
  priority?: number;
  legacyKind?: string;
};

export type HorizonStatusExtension = ExtensionBaseItem & {
  slot: "horizon.status";
  label: string;
  value?: string;
  tone?: ExtensionTone;
  onClick?: () => void | Promise<void>;
  render?: () => ReactNode;
};

export type DeckBandExtension = ExtensionBaseItem & {
  slot: "deck.band";
  title: string;
  render: () => ReactNode;
};

export type ThreadInlineCardExtension = ExtensionBaseItem & {
  slot: "thread.inlineCard";
  title?: string;
  matches?: (context: ThreadInlineCardContext) => boolean;
  render: (context: ThreadInlineCardContext) => ReactNode;
};

export type ReviewOverlayExtension = ExtensionBaseItem & {
  slot: "sheet.reviewOverlay";
  label: string;
  badge?: string | number;
  render: (context: ReviewOverlayContext) => ReactNode;
};

export type SelectionActionExtension = ExtensionBaseItem & {
  slot: "selection.action";
  label: string;
  matches?: (context: SelectionActionContext) => boolean;
  onAction: (context: SelectionActionContext) => void | Promise<void>;
};

export type SlotExtensionItem =
  | HorizonStatusExtension
  | DeckBandExtension
  | ThreadInlineCardExtension
  | ReviewOverlayExtension
  | SelectionActionExtension;

export type SlotExtensionMap = {
  "horizon.status": HorizonStatusExtension;
  "deck.band": DeckBandExtension;
  "thread.inlineCard": ThreadInlineCardExtension;
  "sheet.reviewOverlay": ReviewOverlayExtension;
  "selection.action": SelectionActionExtension;
};

export type ExtensionCommandItem = {
  id: string;
  pluginId: string;
  label: string;
  description?: string;
  sourceSlot: ExtensionSlotId | "command" | "sidebarView";
  legacyKind?: string;
  priority?: number;
  onRun: () => void | Promise<void>;
};

export type SuppressedReason =
  | "native_folio_overlap"
  | "native_canvas_overlap"
  | "unsupported_legacy_kind"
  | "duplicate_id";

export type SuppressedExtensionRecord = {
  id: string;
  pluginId: string;
  legacyKind?: string;
  reason: SuppressedReason;
  detail?: string;
};

export type ExtensionFaultRecord = {
  key: string;
  pluginId: string;
  itemId: string;
  slot: ExtensionSlotId | "command";
  message: string;
  occurredAt: number;
  retryCount: number;
};

export type ExtensionSlowRenderRecord = {
  key: string;
  pluginId: string;
  itemId: string;
  slot: ExtensionSlotId;
  durationMs: number;
  occurredAt: number;
};

export type ExtensionRegistrationBundle = {
  items?: readonly SlotExtensionItem[];
  commands?: readonly ExtensionCommandItem[];
  suppressed?: readonly SuppressedExtensionRecord[];
};

export type ExtensionRegistrySnapshot = {
  version: number;
  slots: {
    [K in ExtensionSlotId]: readonly SlotExtensionMap[K][];
  };
  commands: readonly ExtensionCommandItem[];
  suppressed: readonly SuppressedExtensionRecord[];
  faults: readonly ExtensionFaultRecord[];
  slowRenders: readonly ExtensionSlowRenderRecord[];
  retryNonces: Readonly<Record<string, number>>;
};

export type LegacyPaseoContribution =
  | {
      kind: "headerButton";
      id: string;
      label: string;
      value?: string;
      tone?: ExtensionTone;
      priority?: number;
      overlapsNative?: "folio" | "canvas";
      onClick?: () => void | Promise<void>;
      render?: () => ReactNode;
    }
  | {
      kind: "timelineItem" | "codeBlockRenderer";
      id: string;
      title?: string;
      priority?: number;
      overlapsNative?: "folio" | "canvas";
      matches?: (context: ThreadInlineCardContext) => boolean;
      render: (context: ThreadInlineCardContext) => ReactNode;
    }
  | {
      kind: "workspacePanel";
      id: string;
      label: string;
      badge?: string | number;
      priority?: number;
      overlapsNative?: "folio" | "canvas";
      render: (context: ReviewOverlayContext) => ReactNode;
    }
  | {
      kind: "chatSelectionAction";
      id: string;
      label: string;
      priority?: number;
      overlapsNative?: "folio" | "canvas";
      matches?: (context: SelectionActionContext) => boolean;
      onAction: (context: SelectionActionContext) => void | Promise<void>;
    }
  | {
      kind: "sidebarView" | "command";
      id: string;
      label: string;
      description?: string;
      priority?: number;
      overlapsNative?: "folio" | "canvas";
      onRun: () => void | Promise<void>;
    }
  | {
      kind: string;
      id: string;
      label?: string;
      overlapsNative?: "folio" | "canvas";
    };

export type LegacyPaseoPluginDeclaration = {
  pluginId: string;
  namespace?: string;
  capabilities?: readonly string[];
  overlapsNative?: "folio" | "canvas";
  contributions: readonly LegacyPaseoContribution[];
};
