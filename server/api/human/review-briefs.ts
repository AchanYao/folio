import type { Hono } from "hono";
import { httpError } from "../../errors.js";
import {
  decideReviewBrief,
  getTaskReviewBrief,
  readTaskReviewBriefs,
  redactBriefDecisionResult,
  updateReviewBriefAnnotationStatus,
} from "../../domain/review-briefs.js";
import { requireTask } from "../../domain/workflow/rules.js";
import { presentTask } from "../present.js";
import { readRedactor } from "../../read-redact.js";
import { readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

function parseRevQuery(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw httpError(400, "bad_field", "review_brief.bad_rev");
  const rev = Number(raw);
  if (!Number.isSafeInteger(rev)) throw httpError(400, "bad_field", "review_brief.bad_rev");
  return rev;
}

function parseFilterQuery(raw: string | undefined): "all" | "open" | "addressed" {
  if (raw === undefined || raw === "") return "all";
  if (raw === "all" || raw === "open" || raw === "addressed") return raw;
  throw httpError(400, "bad_field", "review_brief.bad_filter");
}

export function mountHumanReviewBriefsApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  const serviceCtx = {
    store: opts.store,
    bridge: opts.bridge,
    engine: opts.engine,
    knownSecrets: () => opts.store.knownSecrets(),
  };

  app.get("/api/tasks/:id/briefs", (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    return c.json(readTaskReviewBriefs(opts.store, task, readRedactor(opts.store)));
  });

  app.get("/api/tasks/:id/briefs/:briefId", (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    const briefId = c.req.param("briefId");
    const brief = getTaskReviewBrief(opts.store, id, {
      briefId,
      rev: parseRevQuery(c.req.query("rev")),
      annotationFilter: parseFilterQuery(c.req.query("annotationFilter")),
    });
    return c.json({ brief });
  });

  app.post("/api/tasks/:id/briefs/:briefId/decide", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const result = await decideReviewBrief(serviceCtx, c.req.param("id"), c.req.param("briefId"), actor, body);
    const projected = redactBriefDecisionResult(result, readRedactor(opts.store));
    return c.json({
      brief: projected.brief,
      task: presentTask(projected.task),
      commentId: projected.commentId,
      createdAnnotations: projected.createdAnnotations,
      ...(projected.continuation ? { continuation: projected.continuation } : {}),
      ...(projected.notification ? { notification: projected.notification } : {}),
    });
  });

  app.patch("/api/tasks/:id/briefs/:briefId/annotations/:annId", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const result = updateReviewBriefAnnotationStatus(
      opts.store,
      c.req.param("id"),
      c.req.param("briefId"),
      c.req.param("annId"),
      actor,
      body,
    );
    return c.json(result);
  });
}
