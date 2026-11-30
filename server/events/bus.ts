export type FolioEvent = {
  type: string;
  taskId?: string;
  stageRunId?: string;
  at: string;
  payload?: Record<string, unknown>;
};

type FolioListener = (event: FolioEvent) => void;

const listeners = new Set<FolioListener>();

export function onFolioEvent(listener: FolioListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitFolioEvent(event: FolioEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.warn("[folio] 内部事件监听失败", error instanceof Error ? error.name : "error");
    }
  }
}

export function publishComment(row: { id: string; task_id: string; stage_run_id: string | null; actor_type: string; created_at: string }): void {
  emitFolioEvent({
    type: "comment.created",
    taskId: row.task_id,
    stageRunId: row.stage_run_id ?? undefined,
    at: row.created_at,
    payload: { commentId: row.id, actorType: row.actor_type },
  });
}
