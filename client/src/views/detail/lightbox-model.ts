import type {
  AttachmentDto,
  CommentDto,
  CommentImageAnnotationDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { isImageMime } from "./attachment-media";

export type LightboxStageInfo = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
export type LightboxRun = Pick<StageRunDto, "id" | "taskStageId">;

export type SavedAnnotationEntry = {
  key: string;
  comment: CommentDto;
  annotation: CommentImageAnnotationDto;
  refLabel: string;
};

export type DraftBox = {
  localId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  note: string;
};

export type DragState = {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
};

export type ConfirmDiscardAction =
  | { action: "close" }
  | { action: "jump"; commentId: string }
  | { action: "switch"; attachmentId: string };

export type FitSize = { width: number; height: number };

export type ZoomAnchor = {
  rx: number;
  ry: number;
  offsetX: number;
  offsetY: number;
};

export const MIN_DRAG_RATIO = 0.015;
export const ZOOM_STOPS = [1, 1.5, 2, 3, 4] as const;
export type ZoomStop = (typeof ZOOM_STOPS)[number];

export function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(any-pointer: coarse)").matches;
}

export function boxToneForComment(comment: CommentDto, focused: boolean): "primary" | "warning" | "success" {
  if (focused) return "primary";
  if (comment.status === "open") return "warning";
  if (comment.status === "addressed") return "success";
  return "primary";
}

export function stepZoomStop(current: ZoomStop, direction: 1 | -1): ZoomStop {
  const index = ZOOM_STOPS.indexOf(current);
  const safeIndex = index < 0 ? 0 : index;
  const nextIndex = Math.max(0, Math.min(ZOOM_STOPS.length - 1, safeIndex + direction));
  return ZOOM_STOPS[nextIndex]!;
}

export function formatZoomLabel(zoom: ZoomStop, fitLabel: string): string {
  return zoom === 1 ? fitLabel : `${Math.round(zoom * 100)}%`;
}

export function resolveGalleryAttachmentIds(
  requestedIds: readonly string[] | undefined,
  attachments: readonly AttachmentDto[] | undefined,
  currentId: string,
): string[] {
  if (!requestedIds || !attachments) return [currentId];
  const byId = new Map<string, AttachmentDto>();
  for (const item of attachments) byId.set(item.id, item);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of requestedIds) {
    if (seen.has(id)) continue;
    const item = byId.get(id);
    if (!item || !isImageMime(item.mimeType)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function captureZoomAnchor(
  stageRect: { left: number; top: number; width: number; height: number },
  frameRect: { left: number; top: number; width: number; height: number },
  clientPoint?: { clientX: number; clientY: number },
): ZoomAnchor {
  const clientX = clientPoint ? clientPoint.clientX : stageRect.left + stageRect.width / 2;
  const clientY = clientPoint ? clientPoint.clientY : stageRect.top + stageRect.height / 2;
  const rx = frameRect.width > 0 ? clampUnit((clientX - frameRect.left) / frameRect.width) : 0.5;
  const ry = frameRect.height > 0 ? clampUnit((clientY - frameRect.top) / frameRect.height) : 0.5;
  return {
    rx,
    ry,
    offsetX: clientX - stageRect.left,
    offsetY: clientY - stageRect.top,
  };
}

export function computeAnchoredScrollDelta(
  stageRect: { left: number; top: number },
  frameRect: { left: number; top: number; width: number; height: number },
  anchor: ZoomAnchor,
): { dx: number; dy: number } {
  if (frameRect.width <= 0 || frameRect.height <= 0) return { dx: 0, dy: 0 };
  const pointViewportX = frameRect.left + anchor.rx * frameRect.width;
  const pointViewportY = frameRect.top + anchor.ry * frameRect.height;
  const desiredViewportX = stageRect.left + anchor.offsetX;
  const desiredViewportY = stageRect.top + anchor.offsetY;
  return {
    dx: pointViewportX - desiredViewportX,
    dy: pointViewportY - desiredViewportY,
  };
}

function stripMentionsText(body: string, mentions: readonly CommentMention[]): string {
  const ordered = [...mentions].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const mention of ordered) {
    if (mention.start < cursor || mention.end > body.length) continue;
    out += body.slice(cursor, mention.start);
    cursor = mention.end;
  }
  out += body.slice(cursor);
  return out;
}

export function synthesizeAnnotatedBody(
  rawBody: string,
  rawMentions: readonly CommentMention[],
  drafts: readonly DraftBox[],
): { body: string; mentions: CommentMention[] } {
  const notesText = drafts.length === 1
    ? drafts[0]!.note.trim()
    : drafts.map((draft, index) => `[#${index + 1}] ${draft.note.trim()}`).join("\n");
  const withoutMentions = stripMentionsText(rawBody, rawMentions).trim();
  const combined = withoutMentions.length > 0
    ? rawBody
    : rawBody.trim().length > 0
      ? `${rawBody.trimEnd()}\n\n${notesText}`
      : notesText;
  const trimmed = combined.trim();
  const lead = combined.length - combined.trimStart().length;
  const tail = combined.trimEnd().length;
  const mentions = rawMentions.flatMap((mention) => {
    if (mention.end <= lead || mention.start >= tail) return [];
    const start = Math.max(0, mention.start - lead);
    const end = Math.min(trimmed.length, mention.end - lead);
    return end > start ? [{ ...mention, start, end }] : [];
  });
  return { body: trimmed, mentions };
}
