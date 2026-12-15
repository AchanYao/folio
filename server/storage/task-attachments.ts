import { Readable } from "node:stream";
import type { Context } from "hono";
import type { HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { TaskRow } from "../store/tasks.js";
import type { AttachmentRow } from "../store/collaboration.js";
import { HttpError } from "../errors.js";
import { assertStageRunCurrent } from "../domain/stage-run-guard.js";
import { assertTaskNotClosed } from "../domain/task-closure.js";
import {
  attachmentContentHeaders,
  AttachmentStorageError,
  schedulePendingAttachmentDeleteDrain,
  type AttachmentStorage,
} from "./attachments.js";
import { MultipartReadError } from "./multipart.js";

function requireTask(store: DeskStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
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
  if (points.length === 0) throw new HttpError(400, "bad_file", "附件缺少文件名。");
  return points.slice(0, 180).join("");
}

function normalizeMime(value: string): string {
  const mime = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime || "application/octet-stream";
}

export function uploadFailure(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof MultipartReadError) return new HttpError(error.status, error.code, error.message);
  if (error instanceof AttachmentStorageError) {
    const tooLarge = error.message.includes("25");
    return new HttpError(tooLarge ? 413 : 400, tooLarge ? "too_large" : "bad_file", error.message);
  }
  return new HttpError(502, "storage_unavailable", "附件存储暂时不可用。");
}

async function compensateStoredObject(
  opts: { store: DeskStore; storage: AttachmentStorage },
  key: string,
): Promise<void> {
  try {
    await opts.storage.delete(key);
  } catch (error) {
    opts.store.collaboration.enqueuePendingAttachmentDelete(opts.storage.backend, key);
    schedulePendingAttachmentDeleteDrain(opts.store.collaboration, opts.storage);
    console.warn("[folio] 附件补偿删除失败", error instanceof Error ? error.name : "error");
  }
}

export async function persistTaskAttachment(
  opts: { store: DeskStore; storage: AttachmentStorage },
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
  },
): Promise<AttachmentRow> {
  const filename = downloadName(input.filename);
  const mime = normalizeMime(input.mime);
  const assertWritable = () => {
    if (input.stageRunId) assertStageRunCurrent(opts.store, input.taskId, input.stageRunId, input.tokenId);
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
    throw new HttpError(500, "internal", "附件校验失败。");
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
  opts: { store: DeskStore; storage: AttachmentStorage },
  taskId: string,
  attId: string,
): Promise<Response> {
  const row = opts.store.collaboration.getAttachment(attId);
  if (!row || row.task_id !== taskId) throw new HttpError(404, "not_found", "附件不存在。");
  if (row.storage_backend !== opts.storage.backend) {
    throw new HttpError(410, "storage_switched", "该附件存于旧存储后端，当前不可访问。");
  }
  const headers = attachmentContentHeaders(row.mime_type, c.req.query("inline") === "1", row.filename);
  const found = await opts.storage.get(row.storage_key);
  if (!found) throw new HttpError(404, "not_found", "附件文件不存在。");
  const web = Readable.toWeb(found.stream) as ReadableStream;
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Type", headers.contentType);
  c.header("Content-Disposition", headers.contentDisposition);
  if (found.size != null) c.header("Content-Length", String(found.size));
  return c.body(web);
}
