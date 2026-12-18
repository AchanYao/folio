import type { InboxItemDto } from "@shared/dto/inbox";
import type { MessageKey } from "@/lib/messages";

export const inboxNext: Record<InboxItemDto["reason"], MessageKey> = {
  permission: "checkPermissionsOrTheTurn",
  blocked: "openTheTaskToSee",
  needs_check: "openTheTaskToVerify",
  awaiting_review: "reviewTheDeliveryAndDecide",
  awaiting_delivery: "deliverApproveOrSendBack",
  workflow_failed: "checkFailureThenSendBack",
  execution_error: "continueInPaseoOrApprove",
  runtime_interrupted: "runtimeInterruptedNext",
  paseo_unreachable: "waitForAutomaticVerificationBefore",
  upstream_closed: "resolveClosedDependency",
  stage_wait_blocked: "cancelStageWait",
  stage_timeout: "stageTimeoutNext",
};

export const inboxActionVerb: Record<string, MessageKey> = {
  approve: "inboxActionApprove",
  reject: "inboxActionReject",
  accept: "inboxActionAccept",
  close: "inboxActionClose",
  cancel: "inboxActionCancel",
  snooze: "inboxActionSnooze",
};
