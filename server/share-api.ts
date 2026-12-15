import type { Context, Hono } from "hono";
import { SHARE_HEADER } from "@shared/share-link.js";
import { newId } from "./crypto.js";
import type { DeskStore } from "./store/index.js";
import { HttpError } from "./errors.js";
import { ownerHashKey } from "./site-passphrase.js";
import {
  booleanFlag,
  hashShareToken,
  newShareId,
  newShareToken,
  presentShareLink,
  presentShareView,
  resolveShareExpiry,
  shareDisabled,
  shareUnavailable,
} from "./share.js";

type Human = { kind: "human"; name: string };

type ShareApiOptions = {
  store: DeskStore;
  demo: boolean;
  beforeShareWrite?: () => void | Promise<void>;
};

function shareLinksEnabled(store: DeskStore, demo: boolean): boolean {
  return demo || Boolean(store.settings.getSetting(ownerHashKey));
}

export function mountShareApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: ShareApiOptions,
  human: (c: Context) => Human,
): void {
  app.get("/api/share", (c) => {
    if (!shareLinksEnabled(opts.store, opts.demo)) throw shareUnavailable();
    const token = c.req.header(SHARE_HEADER)?.trim() ?? "";
    if (!token || token.length > 200) throw shareUnavailable();
    const link = opts.store.shares.findTaskShareLinkByHash(hashShareToken(token));
    if (!shareLinksEnabled(opts.store, opts.demo) || !link || link.revoked_at || Date.parse(link.expires_at) <= Date.now()) {
      throw shareUnavailable();
    }
    const task = opts.store.tasks.getTask(link.task_id);
    if (!task) throw shareUnavailable();
    const stages = opts.store.workflow.listTaskStages(task.id);
    const runs = opts.store.runs.listStageRuns(task.id);
    const comments = link.include_comments === 1 ? opts.store.collaboration.listComments(task.id) : [];
    return c.json(presentShareView(task, stages, runs, comments, link));
  });

  app.get("/api/tasks/:id/shares", (c) => {
    if (!shareLinksEnabled(opts.store, opts.demo)) throw shareDisabled();
    human(c);
    const task = opts.store.tasks.getTask(c.req.param("id"));
    if (!task) throw new HttpError(404, "not_found", "任务不存在。");
    const now = Date.now();
    return c.json({ shares: opts.store.shares.listTaskShareLinks(task.id).map((row) => presentShareLink(row, now)) });
  });

  app.post("/api/tasks/:id/shares", async (c) => {
    requireShareWriter(c, human);
    const body = await readBody(c);
    const now = Date.now();
    const expiresAt = resolveShareExpiry(body, now);
    const includeComments = booleanFlag(body.includeComments, "附带评论需要是布尔值。", "Include comments must be a boolean.");
    const includeWorkflow = booleanFlag(body.includeWorkflow, "附带流程需要是布尔值。", "Include workflow must be a boolean.");
    const token = newShareToken();
    const createdAt = new Date(now).toISOString();
    const row = {
      id: newShareId(),
      task_id: c.req.param("id"),
      token_hash: hashShareToken(token),
      include_comments: includeComments ? 1 : 0,
      include_workflow: includeWorkflow ? 1 : 0,
      expires_at: expiresAt,
      revoked_at: null,
      created_at: createdAt,
    };
    await opts.beforeShareWrite?.();
    opts.store.transaction(() => {
      const current = requireShareWriter(c, human);
      if (!shareLinksEnabled(opts.store, opts.demo)) throw shareDisabled();
      const task = opts.store.tasks.getTask(row.task_id);
      if (!task) throw new HttpError(404, "not_found", "任务不存在。");
      opts.store.shares.insertTaskShareLink(row);
      opts.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: task.id,
        actor_type: "human",
        actor_name: current.name,
        kind: "share_created",
        body: `创建了限时只读链接 ${row.id}，到期 ${expiresAt}。附带评论：${includeComments ? "是" : "否"}。附带流程：${includeWorkflow ? "是" : "否"}。`,
        created_at: createdAt,
      });
    });
    return c.json({ share: presentShareLink(row, now), token }, 201);
  });

  app.post("/api/tasks/:id/shares/:shareId/revoke", async (c) => {
    requireShareWriter(c, human);
    const taskId = c.req.param("id");
    const shareId = c.req.param("shareId");
    const now = Date.now();
    const revokedAt = new Date(now).toISOString();
    await opts.beforeShareWrite?.();
    const saved = opts.store.transaction(() => {
      const current = requireShareWriter(c, human);
      if (!shareLinksEnabled(opts.store, opts.demo)) throw shareDisabled();
      const task = opts.store.tasks.getTask(taskId);
      if (!task) throw new HttpError(404, "not_found", "任务不存在。");
      const existing = opts.store.shares.getTaskShareLink(shareId);
      if (!existing || existing.task_id !== taskId) {
        throw new HttpError(404, "not_found", "找不到这条分享链接。", undefined, "That share link was not found.");
      }
      if (!existing.revoked_at && opts.store.shares.revokeTaskShareLink(shareId, taskId, revokedAt)) {
        opts.store.collaboration.insertActivity({
          id: newId("act"),
          task_id: taskId,
          actor_type: "human",
          actor_name: current.name,
          kind: "share_revoked",
          body: `作废了限时只读链接 ${shareId}。`,
          created_at: revokedAt,
        });
      }
      return opts.store.shares.getTaskShareLink(shareId)!;
    });
    return c.json({ share: presentShareLink(saved, now) });
  });
}

function requireShareWriter(c: Context, human: (c: Context) => Human): Human {
  const actor = human(c);
  if (!c.req.header("origin")) {
    throw new HttpError(403, "origin", "来源不被接受。", undefined, "The origin is not accepted.");
  }
  return actor;
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}
