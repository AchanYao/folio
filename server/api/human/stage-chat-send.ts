import type { Hono } from "hono";
import { COMMENT_BODY_MAX } from "@shared/comment-semantics.js";
import type { ChatDelivery } from "@shared/dto/stage-chat.js";
import {
  normalizeStageChatClientMessageId,
  sendDirectStageChat,
} from "../../domain/stage-chat-admission.js";
import { inspectStageChatDeliveryStatus } from "../../domain/stage-chat-status.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { resolveUploadReceipts } from "../../paseo/agent-attachments.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import type { FolioStore } from "../../store/index.js";
import { readStrictBody, requireHuman, requireTask, type AppEnv } from "./context.js";

function exactQueryParam(values: string[] | undefined): string {
  if (!values || values.length !== 1) throw httpError(400, "bad_field", "stage_chat.status_query_invalid");
  const trimmed = values[0]!.trim();
  if (!trimmed || trimmed.length > 200) throw httpError(400, "bad_field", "stage_chat.status_query_invalid");
  return trimmed;
}

function parseExactGeneration(values: string[] | undefined): number {
  const raw = exactQueryParam(values);
  if (!/^\d+$/.test(raw)) throw httpError(400, "bad_field", "stage_chat.status_query_invalid");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw httpError(400, "bad_field", "stage_chat.status_query_invalid");
  return parsed;
}

export function mountStageChatSend(
  app: Hono<AppEnv>,
  opts: { store: FolioStore; bridge: PaseoBridge; engine: WorkflowEngine },
): void {
  app.post("/api/tasks/:id/runs/:runId/messages", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const runId = text(c.req.param("runId"), "运行", 1, 120);
    const messageText = text(body.text, "消息", 1, COMMENT_BODY_MAX);
    const clientMessageId = normalizeStageChatClientMessageId(body.clientMessageId);
    let activeTurnBehavior: "queue" | "steer" = "queue";
    if (body.activeTurnBehavior !== undefined && body.activeTurnBehavior !== null && body.activeTurnBehavior !== "") {
      if (body.activeTurnBehavior === "queue" || body.activeTurnBehavior === "steer") {
        activeTurnBehavior = body.activeTurnBehavior;
      } else {
        throw httpError(400, "bad_field", "field.wrong_type", { label: "activeTurnBehavior" });
      }
    }
    if (body.providerSwitch !== undefined && body.providerSwitch !== null) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "providerSwitch" });
    }
    let uploadIds: string[] | undefined;
    if (body.uploadIds !== undefined && body.uploadIds !== null) {
      if (!Array.isArray(body.uploadIds)) throw httpError(400, "bad_field", "field.wrong_type", { label: "uploadIds" });
      uploadIds = body.uploadIds.map((item) => text(item, "uploadId", 1, 120));
    }
    const result = await sendDirectStageChat(opts, task, runId, messageText, clientMessageId, {
      activeTurnBehavior,
      ...(uploadIds?.length
        ? {
            resolveAttachments: (connectionId, endpointGeneration) =>
              resolveUploadReceipts(connectionId, endpointGeneration, uploadIds),
          }
        : {}),
    });
    return c.json(result.body, result.status);
  });

  app.get("/api/tasks/:id/runs/:runId/messages/:messageId/status", async (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const runId = text(c.req.param("runId"), "运行", 1, 120);
    const messageId = text(c.req.param("messageId"), "消息 ID", 1, 240);
    const delivery: ChatDelivery = {
      connectionId: exactQueryParam(c.req.queries("connectionId")),
      endpointGeneration: parseExactGeneration(c.req.queries("endpointGeneration")),
      agentId: exactQueryParam(c.req.queries("agentId")),
      messageId,
    };
    const status = await inspectStageChatDeliveryStatus(opts, task.id, runId, delivery);
    return c.json(status, 200);
  });
}
