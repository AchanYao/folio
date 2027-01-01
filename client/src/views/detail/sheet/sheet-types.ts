import type { ChatBinding, ChatEntry } from "@shared/dto/stage-chat";
import type { DisplayText } from "@/lib/messages";
import type { ChatStreamStatus } from "./stage-chat-types";
import type { ReconcileOutcome } from "./stage-chat-api";
import type { RunProof } from "./stage-chat-attribution";

export type SheetChatRole = "active" | "late" | "unproven";

export type SheetChatItem = {
  key: string;
  entry: ChatEntry;
  commentId?: string;
  role: SheetChatRole;
  targetRunId: string | null;
  windowRunId: string | null;
  unprovenReason: string | null;
};

export type SheetLocalState = "pending" | "queued" | "unknown" | "confirmed_queued" | "confirmed_timeline";

export type SheetLocalItem = {
  key: string;
  messageId: string;
  clientMessageId: string;
  text: string;
  at: string;
  runId: string | null;
  binding: ChatBinding;
  state: SheetLocalState;
  source: "chat" | "comment";
  reason: string | null;
  reconcile: ReconcileOutcome | null;
};

export type SheetFoldEntry = {
  key: string;
  entry: ChatEntry;
  commentId?: string;
  proof: RunProof;
};

export type SheetStageFold = {
  key?: string;
  attempt?: number;
  stageId: string;
  runId: string | null;
  name: string;
  position: number;
  status: "delivered" | "history" | "active" | "pending";
  summary: string;
  time: string;
  entries: SheetFoldEntry[];
  unproven: SheetFoldEntry[];
  hasBinding: boolean;
  loading: boolean;
  loaded: boolean;
  unavailableReason: string | null;
  needsEarlier: boolean;
  hasOlder: boolean;
  loadingEarlier: boolean;
  expanded: boolean;
  sameSession: boolean;
  onExpand: () => void;
  onLoadEarlier: () => void;
};

export type SheetSendOutcome =
  | { kind: "accepted" }
  | { kind: "rejected"; displayText: DisplayText }
  | { kind: "unknown" };

export type SheetTimelineController = {
  interactive: boolean;
  chatRoute: boolean;
  chatConnecting?: boolean;
  streamStatus: ChatStreamStatus;
  streamUnavailableReason: string | null;
  activeRunId: string | null;
  activeItems: SheetChatItem[];
  localItems: SheetLocalItem[];
  linkedCommentIds: Set<string>;
  pairedCommentIds: Set<string>;
  commentTargetRunIds: Map<string, string>;
  reconciledReceipts?: ReadonlyMap<string, ReconcileOutcome | null>;
  recordUnknownSubmission?: (input: { submissionId: string; runId: string; text: string }) => void;
  retry?: () => void;
  unknownItems: SheetLocalItem[];
  reconciling: boolean;
  closed: boolean;
  resetReason: string | null;
  gap: boolean;
  hasOlder: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => void;
  reconcile: (item: SheetLocalItem) => void;
  sendChat: (text: string, options?: { activeTurnBehavior?: "queue" | "steer"; uploadIds?: string[] }) => Promise<SheetSendOutcome>;
  ensureStageLoaded?: (stageId: string, options?: { expand?: boolean }) => void;
  folds: SheetStageFold[];
};
