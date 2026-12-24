/**
 * Task event types emitted by Folio and persisted in `task_events`.
 * Shared by the web SSE subscriber because EventSource.onmessage skips named `event:` frames.
 */
export const TASK_EVENT_STREAM_TYPES = [
  "task.status_changed",
  "task.closed",
  "workflow.state_changed",
  "workflow.completed",
  "stage.entered",
  "stage.delivered",
  "stage.rejected",
  "stage.wait_started",
  "stage.wait_canceled",
  "stage.wait_satisfied",
  "stage.timeout_escalated",
  "inbox.entered",
] as const;

export type TaskEventStreamType = (typeof TASK_EVENT_STREAM_TYPES)[number];
