import { extensionRegistry, type ExtensionRegistry } from "./registry";
import type {
  ExtensionCommandItem,
  ExtensionRegistrationBundle,
  LegacyPaseoContribution,
  LegacyPaseoPluginDeclaration,
  SlotExtensionItem,
  SuppressedExtensionRecord,
  SuppressedReason,
} from "./types";

const FOLIO_OVERLAP_RE = /(?:^|[-_.:/])(folio|paseo-folio|task-board|task-detail|workflow-board|inbox-queue)(?:$|[-_.:/])/i;
const CANVAS_OVERLAP_RE = /(?:^|[-_.:/])(canvas|paseo-canvas|factory-canvas|swimlane-canvas)(?:$|[-_.:/])/i;

function detectNativeOverlap(
  declaration: LegacyPaseoPluginDeclaration,
  contribution: LegacyPaseoContribution,
): Extract<SuppressedReason, "native_folio_overlap" | "native_canvas_overlap"> | null {
  const explicit = contribution.overlapsNative ?? declaration.overlapsNative;
  if (explicit === "folio") return "native_folio_overlap";
  if (explicit === "canvas") return "native_canvas_overlap";

  const probes = [
    declaration.pluginId,
    declaration.namespace ?? "",
    contribution.id,
    ...(declaration.capabilities ?? []),
  ];
  for (const probe of probes) {
    if (FOLIO_OVERLAP_RE.test(probe)) return "native_folio_overlap";
    if (CANVAS_OVERLAP_RE.test(probe)) return "native_canvas_overlap";
  }
  return null;
}

export function adaptLegacyPaseoPlugin(declaration: LegacyPaseoPluginDeclaration): ExtensionRegistrationBundle {
  const items: SlotExtensionItem[] = [];
  const commands: ExtensionCommandItem[] = [];
  const suppressed: SuppressedExtensionRecord[] = [];
  const { pluginId } = declaration;

  for (const contribution of declaration.contributions) {
    const overlap = detectNativeOverlap(declaration, contribution);
    if (overlap) {
      suppressed.push({
        id: contribution.id,
        pluginId,
        legacyKind: contribution.kind,
        reason: overlap,
      });
      continue;
    }

    switch (contribution.kind) {
      case "headerButton": {
        const c = contribution as Extract<LegacyPaseoContribution, { kind: "headerButton" }>;
        items.push({
          slot: "horizon.status",
          id: c.id,
          pluginId,
          label: c.label,
          value: c.value,
          tone: c.tone,
          priority: c.priority,
          legacyKind: c.kind,
          onClick: c.onClick,
          render: c.render,
        });
        break;
      }
      case "timelineItem":
      case "codeBlockRenderer": {
        const c = contribution as Extract<LegacyPaseoContribution, { kind: "timelineItem" | "codeBlockRenderer" }>;
        items.push({
          slot: "thread.inlineCard",
          id: c.id,
          pluginId,
          title: c.title,
          priority: c.priority,
          legacyKind: c.kind,
          matches: c.matches,
          render: c.render,
        });
        break;
      }
      case "workspacePanel": {
        const c = contribution as Extract<LegacyPaseoContribution, { kind: "workspacePanel" }>;
        items.push({
          slot: "sheet.reviewOverlay",
          id: c.id,
          pluginId,
          label: c.label,
          badge: c.badge,
          priority: c.priority,
          legacyKind: c.kind,
          render: c.render,
        });
        break;
      }
      case "chatSelectionAction": {
        const c = contribution as Extract<LegacyPaseoContribution, { kind: "chatSelectionAction" }>;
        items.push({
          slot: "selection.action",
          id: c.id,
          pluginId,
          label: c.label,
          priority: c.priority,
          legacyKind: c.kind,
          matches: c.matches,
          onAction: c.onAction,
        });
        break;
      }
      case "sidebarView":
      case "command": {
        const c = contribution as Extract<LegacyPaseoContribution, { kind: "sidebarView" | "command" }>;
        commands.push({
          id: c.id,
          pluginId,
          label: c.label,
          description: c.description,
          sourceSlot: c.kind,
          legacyKind: c.kind,
          priority: c.priority,
          onRun: c.onRun,
        });
        break;
      }
      default: {
        suppressed.push({
          id: contribution.id,
          pluginId,
          legacyKind: contribution.kind,
          reason: "unsupported_legacy_kind",
          detail: contribution.kind,
        });
        break;
      }
    }
  }

  return { items, commands, suppressed };
}

export function registerLegacyPaseoPlugin(
  declaration: LegacyPaseoPluginDeclaration,
  registry: ExtensionRegistry = extensionRegistry,
): () => void {
  return registry.register(adaptLegacyPaseoPlugin(declaration));
}
