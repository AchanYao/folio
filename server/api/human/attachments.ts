import { rm } from "node:fs/promises";
import type { Hono } from "hono";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import { httpError } from "../../errors.js";
import { presentAttachment } from "../present.js";
import { drainPendingAttachmentDeletes, type AttachmentStorage } from "../../storage/attachments.js";
import { parseStreamingUpload } from "../../storage/multipart.js";
import { persistTaskAttachment, sendTaskAttachment, uploadFailure } from "../../storage/task-attachments.js";
import type { FolioStore } from "../../store/index.js";
import { requireHuman, requireTask, type AppEnv } from "./context.js";

export function mountHumanAttachmentsApi(app: Hono<AppEnv>, opts: { store: FolioStore; storage: AttachmentStorage }): void {
  app.post("/api/tasks/:id/attachments", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    let parsed;
    try {
      parsed = await parseStreamingUpload(c.req.raw);
    } catch (error) {
      throw uploadFailure(error);
    }
    try {
      const row = await persistTaskAttachment(opts, {
        taskId: task.id,
        stageRunId: null,
        uploadedByType: "human",
        uploadedByName: actor.name,
        filename: parsed.filename,
        mime: parsed.mime,
        filePath: parsed.filePath,
        size: parsed.size,
        sha256: parsed.sha256,
      });
      return c.json({ attachment: presentAttachment(row) }, 201);
    } finally {
      await rm(parsed.dir, { recursive: true, force: true });
    }
  });

  app.get("/api/tasks/:id/attachments/:attId", async (c) => {
    requireHuman(c, opts.store);
    requireTask(opts.store, c.req.param("id"));
    return sendTaskAttachment(c, opts, c.req.param("id"), c.req.param("attId"));
  });

  app.delete("/api/tasks/:id/attachments/:attId", async (c) => {
    requireHuman(c, opts.store);
    const cleanup = opts.store.transaction(() => {
      const task = requireTask(opts.store, c.req.param("id"));
      assertTaskNotClosed(task);
      const row = opts.store.collaboration.getAttachment(c.req.param("attId"));
      if (!row || row.task_id !== task.id) throw httpError(404, "not_found", "attachment.not_found");
      // Commit the visible deletion before touching storage: close must never observe a row
      // whose bytes are already scheduled for irreversible deletion.
      const activeBackend = row.storage_backend === opts.storage.backend;
      if (activeBackend) opts.store.collaboration.enqueuePendingAttachmentDelete(row.storage_backend, row.storage_key);
      opts.store.collaboration.deleteAttachment(row.id);
      return activeBackend;
    });
    if (cleanup) await drainPendingAttachmentDeletes(opts.store.collaboration, opts.storage);
    return c.json({ ok: true });
  });
}