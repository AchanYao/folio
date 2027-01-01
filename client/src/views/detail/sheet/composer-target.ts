import type { SheetLens } from "@/lib/sheet-lens";
import type { SheetTimelineController } from "./sheet-types";
import { isOpenRun } from "./stage-chat-types";

export type ComposerTarget = "agent" | "note";

export type ComposerLockReason =
  | "follow"
  | "human_only"
  | "delay"
  | "webhook"
  | "auto_reject_parked"
  | "closed"
  | "no_active_agent"
  | "stream_unavailable";

export type ComposerTargetRun = {
  id: string;
  kind?: string;
  status?: string;
  driverType?: string | null;
  autoRejectParked?: boolean;
  paseoUnreachableAt?: string | null;
  capabilities?: { interactiveChat?: boolean };
  connectionId?: string | null;
  paseoAgentId?: string | null;
  paseoEndpointGeneration?: number | null;
};

export type ComposerTargetInput = {
  lens: SheetLens;
  selectedStageId: string | null;
  currentStageId: string | null;
  activeStageKind: string | null;
  activeRun: ComposerTargetRun | null;
  unified: Pick<
    SheetTimelineController,
    "interactive" | "chatRoute" | "chatConnecting" | "streamStatus" | "streamUnavailableReason" | "closed" | "activeRunId"
  > | null;
  followActive: boolean;
  manualOverride: ComposerTarget | null;
};

export type ComposerTargetResolution = {
  target: ComposerTarget;
  defaultTarget: ComposerTarget;
  canToggle: boolean;
  agentEligible: boolean;
  connecting: boolean;
  agentReady: boolean;
  lockReason: ComposerLockReason | null;
};

function resolveLockReason(input: ComposerTargetInput): ComposerLockReason {
  if (input.followActive) return "follow";
  if (input.unified?.closed) return "closed";
  const effectiveKind = input.activeRun?.kind ?? input.activeStageKind ?? null;
  if (effectiveKind === "human_only") return "human_only";
  if (effectiveKind === "delay") return "delay";
  if (input.activeRun?.driverType === "webhook") return "webhook";
  if (input.activeRun?.autoRejectParked) return "auto_reject_parked";
  if (input.activeRun?.paseoUnreachableAt) return "stream_unavailable";
  if (input.unified?.interactive && input.unified.streamStatus === "unavailable") return "stream_unavailable";
  return "no_active_agent";
}

/**
 * Resolves the unified bottom composer target ("agent" vs "note") deterministically from
 * the active lens, stage selection, Paseo stream readiness/connecting state, and follow-up state.
 */
export function resolveComposerTarget(input: ComposerTargetInput): ComposerTargetResolution {
  const { unified, activeRun, followActive, lens, selectedStageId, currentStageId, manualOverride } = input;
  const agentReady = Boolean(unified?.chatRoute && !unified.closed);
  const connecting = Boolean(
    unified
    && !unified.closed
    && !agentReady
    && !activeRun?.paseoUnreachableAt
    && (
      unified.chatConnecting === true
      || (
        unified.interactive
        && unified.streamStatus === "connecting"
        && (!activeRun || ((activeRun.status === undefined || isOpenRun({ status: activeRun.status })) && !activeRun.autoRejectParked))
      )
    ),
  );
  const agentEligible = agentReady || connecting;

  if (followActive || !agentEligible) {
    return {
      target: "note",
      defaultTarget: "note",
      canToggle: false,
      agentEligible: false,
      connecting: false,
      agentReady: false,
      lockReason: resolveLockReason(input),
    };
  }

  const viewingHistoricalStage = lens === "chat"
    && selectedStageId !== null
    && selectedStageId !== currentStageId;
  const defaultTarget: ComposerTarget = (lens === "workflow" || viewingHistoricalStage) ? "note" : "agent";
  const target: ComposerTarget = manualOverride ?? defaultTarget;

  return {
    target,
    defaultTarget,
    canToggle: true,
    agentEligible: true,
    connecting,
    agentReady,
    lockReason: null,
  };
}
