import type { DriverDispatchMetaDto, ExecutionDriverCapabilities, ExecutionDriverType, ExecutionEnvironment, ExecutionEnvironmentGap } from "@shared/dto/execution-driver.js";
import type { ExplainedError } from "@shared/dto/common.js";
import type { ChatBinding, ChatCursor, ChatFrame, ChatTimeline } from "@shared/dto/stage-chat.js";
import type { StageTimeoutDiagnosticResponseDto } from "@shared/stage-timeout.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { CommandOutcome } from "./paseo.js";

export type DispatchStageInput = { run: StageRunRow; token: string; countRetry?: boolean };
export type DriverDispatchResult = CommandOutcome<DriverDispatchMetaDto> | { kind: "delegated" | "deferred" };
export type DriverReconcileResult = "checked" | "dispatched" | "marked_unreconciled" | "deferred" | "failed" | "noop";
export type DriverContinuationIntent = "brief_continue" | "mention" | "brief_ask";
export type DriverContinuationResult<T> = { kind: "delegated"; value: T } | { kind: "unsupported" };

export type WebhookDispatchSnapshot = {
  url: string;
  signingSecret: string;
  customHeaders: Readonly<Record<string, string>>;
  payloadTemplate: Record<string, unknown> | null;
  envelope: Record<string, unknown>;
  deliveryId: string;
  dispatchedAt: string;
  signal: AbortSignal;
};
export type DriverHttpOutcome = { outcome: CommandOutcome<DriverDispatchMetaDto>; meta: DriverDispatchMetaDto };
export type DriverDispatchRuntime = {
  paseo(): Promise<DriverDispatchResult>;
  webhook(send: (snapshot: WebhookDispatchSnapshot) => Promise<DriverHttpOutcome>): Promise<DriverDispatchResult>;
};
export type DriverReconcileRuntime = {
  paseo(): Promise<void>;
  webhook(): Promise<DriverReconcileResult>;
};

export type DriverTestResult = { ok: boolean; httpStatus: number | null; durationMs: number | null; errorSummary: string | null }
  | { ok: true; agentCount: number; compatWarning: string | null } | { ok: false; error: ExplainedError };
export type DriverTimelineQuery = { direction: "tail" | "before" | "after"; cursor?: ChatCursor; limit: number };
export type DriverTimelineReadInput = { binding: ChatBinding; query: DriverTimelineQuery };
export type DriverTimelineStreamInput = {
  binding: ChatBinding;
  after?: ChatCursor;
  isCurrentRun: () => boolean;
  onCurrentRunChanged?: (listener: () => void) => () => void;
  signal: AbortSignal;
};
export type DriverStreamAdapter = {
  readTimeline(input: DriverTimelineReadInput): Promise<ChatTimeline>;
  openTimelineStream(input: DriverTimelineStreamInput): DriverTimelineStream;
};
export type DriverTimelineStream = AsyncIterable<ChatFrame> & { canEmit?: () => boolean };
export type DriverWorkspaceAdapter = { open(runId: string): Promise<unknown> };

export const UNSUPPORTED_DIAGNOSTIC = { available: false, reason: "unsupported", diagnostic: null } as const;

export interface ExecutionDriver {
  readonly type: ExecutionDriverType;
  readonly capabilities: ExecutionDriverCapabilities;
  readonly streams?: DriverStreamAdapter;
  readonly workspace?: DriverWorkspaceAdapter;
  validateStageEnvironment(input: ExecutionEnvironment): ExecutionEnvironmentGap[];
  isTargetReady(connectionId: string, observedReadiness?: (id: string) => boolean): boolean;
  dispatchStage(input: DispatchStageInput, runtime: DriverDispatchRuntime): Promise<DriverDispatchResult>;
  reconcileRun(run: StageRunRow, runtime: DriverReconcileRuntime): Promise<DriverReconcileResult>;
  sendContinuation<T>(intent: DriverContinuationIntent, send: () => Promise<T>): Promise<DriverContinuationResult<T>>;
  readTimeoutDiagnostic(read: () => Promise<StageTimeoutDiagnosticResponseDto>): Promise<StageTimeoutDiagnosticResponseDto>;
  testConnection(connectionId: string): Promise<DriverTestResult>;
  onStageDelivered(run: StageRunRow, finish: () => void): void;
  onWorkflowTerminal(input: { taskId: string; outcome: "completed" | "closed" }, finish: () => void): void;
}

export interface ExecutionDriverRegistry {
  require(type: ExecutionDriverType): ExecutionDriver;
}
