import { Readable } from "node:stream";
import type { Context } from "hono";
import type { HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import type { AttachmentRow } from "../store/collaboration.js";
import { httpError, HttpError } from "../errors.js";
import { assertStageRunCurrent } from "../domain/stage-run-guard.js";
import { assertClientTokenStillActive } from "../token-auth.js";
import { assertTaskNotClosed } from "../domain/task-closure.js";
import {
  attachmentContentHeaders,
  AttachmentStorageError,
  schedulePendingAttachmentDeleteDrain,
  type AttachmentStorage,
} from "./attachments.js";
import { MultipartReadError } from "./multipart.js";

function requireTask(store: FolioStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

function downloadName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (const char of base) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) cleaned += char;
  }
  const points = Array.from(cleaned.trim());
  if (points.length === 0) throw httpError(400, "bad_file", "attachment.missing_filename");
  return points.slice(0, 180).join("");
}

function normalizeMime(value: string): string {
  const mime = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime || "application/octet-stream";
}

export function uploadFailure(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof MultipartReadError) {
    return httpError(error.status, error.code, error.errorKey, error.errorParams);
  }
  if (error instanceof AttachmentStorageError) {
    const tooLarge = error.errorKey === "attachment.too_large";
    const status = tooLarge ? 413 : 400;
    return httpError(status, tooLarge ? "too_large" : "bad_file", error.errorKey, error.errorParams);
  }
  return httpError(502, "storage_unavailable", "attachment.storage_unavailable");
}

async function compensateStoredObject(
  opts: { store: FolioStore; storage: AttachmentStorage },
  key: string,
): Promise<void> {
  try {
    await opts.storage.delete(key);
  } catch (error) {
    try {
      opts.store.collaboration.enqueuePendingAttachmentDelete(opts.storage.backend, key);
      schedulePendingAttachmentDeleteDrain(opts.store.collaboration, opts.storage);
    } catch (enqueueError) {
      console.warn("[folio] 附件补偿入队失败", enqueueError instanceof Error ? enqueueError.name : "error");
    }
    console.warn("[folio] 附件补偿删除失败", error instanceof Error ? error.name : "error");
  }
}

export async function persistTaskAttachment(
  opts: { store: FolioStore; storage: AttachmentStorage },
  input: {
    taskId: string;
    stageRunId: string | null;
    uploadedByType: HumanAgentActorType;
    uploadedByName: string;
    filename: string;
    mime: string;
    filePath: string;
    size: number;
    sha256: string;
    tokenId?: string | null;
    clientTokenId?: string | null;
  },
): Promise<AttachmentRow> {
  const filename = downloadName(input.filename);
  const mime = normalizeMime(input.mime);
  const assertWritable = () => {
    if (input.stageRunId) assertStageRunCurrent(opts.store, input.taskId, input.stageRunId, input.tokenId);
    if (input.clientTokenId) assertClientTokenStillActive(opts.store, input.clientTokenId);
    assertTaskNotClosed(requireTask(opts.store, input.taskId));
  };
  assertWritable();
  const id = newId("att");
  const key = opts.storage.objectKey(input.taskId, id);
  let saved;
  try {
    saved = await opts.storage.put(key, input.filePath, input.size, mime);
  } catch (error) {
    throw uploadFailure(error);
  }
  if (saved.sha256 !== input.sha256 || saved.size !== input.size) {
    await compensateStoredObject(opts, key);
    throw httpError(500, "internal", "attachment.verify_failed");
  }
  const row: AttachmentRow = {
    id,
    task_id: input.taskId,
    stage_run_id: input.stageRunId,
    filename,
    mime_type: mime,
    size_bytes: saved.size,
    sha256: saved.sha256,
    storage_backend: opts.storage.backend,
    storage_key: key,
    uploaded_by_type: input.uploadedByType,
    uploaded_by_name: input.uploadedByName,
    created_at: new Date().toISOString(),
  };
  try {
    opts.store.transaction(() => {
      assertWritable();
      opts.store.collaboration.insertAttachment(row);
    });
  } catch (error) {
    await compensateStoredObject(opts, key);
    throw error;
  }
  return row;
}

export async function sendTaskAttachment(
  c: Context,
  opts: { store: FolioStore; storage: AttachmentStorage },
  taskId: string,
  attId: string,
): Promise<Response> {
  const row = opts.store.collaboration.getAttachment(attId);
  if (!row || row.task_id !== taskId) throw httpError(404, "not_found", "attachment.not_found");
  if (row.storage_backend !== opts.storage.backend) {
    throw httpError(410, "storage_switched", "attachment.backend_switched");
  }
  const headers = attachmentContentHeaders(row.mime_type, c.req.query("inline") === "1", row.filename);
  const found = await opts.storage.get(row.storage_key);
  if (!found) throw httpError(404, "not_found", "attachment.file_not_found");
  const web = Readable.toWeb(found.stream) as ReadableStream;
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Type", headers.contentType);
  c.header("Content-Disposition", headers.contentDisposition);
  if (found.size != null) c.header("Content-Length", String(found.size));
  return c.body(web);
}
