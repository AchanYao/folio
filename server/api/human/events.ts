import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { newId } from "../../crypto.js";
import {
  existingDelivery,
  ingestExternalEvent,
  recordIgnoredInbound,
  sourceNamespace,
  type InboundEventInput,
} from "../../domain/events.js";
import { HttpError } from "../../errors.js";
import { getEventAdapter } from "../../events/adapters.js";
import { MAX_HOOK_BYTES, readBoundedBody } from "../../http-body.js";
import { presentExternalEventIngest } from "../../present.js";
import { requireHuman, type AppEnv } from "./context.js";
import { mountEventRoutes, type EventApiOptions } from "../shared/events.js";

function signatureOk(secret: string, raw: Buffer, header: string | undefined): boolean {
  const mac = createHmac("sha256", secret).update(raw).digest();
  const match = header ? /^sha256=([0-9a-fA-F]+)$/.exec(header.trim()) : null;
  const given = match?.[1] ? Buffer.from(match[1], "hex") : Buffer.alloc(0);
  if (given.length !== mac.length || given.length === 0) {
    timingSafeEqual(mac, mac);
    return false;
  }
  return timingSafeEqual(given, mac);
}

function bearerOk(secret: string, header: string | undefined): boolean {
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  const presented = match?.[1] ?? "";
  const left = createHash("sha256").update(secret).digest();
  const right = createHash("sha256").update(presented).digest();
  return timingSafeEqual(left, right) && presented.length > 0;
}

export function mountHumanEventApi(app: Hono<AppEnv>, opts: EventApiOptions): void {
  mountEventRoutes(app, "/api", opts, (c) => {
    requireHuman(c, opts.store);
  }, true);

  // Inbound webhooks authenticate with the per-source secret, not the human session.
  app.post("/api/hooks/events/:sourceId", async (c) => {
    const source = opts.store.events.getEventSource(c.req.param("sourceId"));
    if (!source) throw new HttpError(404, "not_found", "事件源不存在。");
    if (source.enabled !== 1) throw new HttpError(403, "source_disabled", "事件源已停用。");
    const secret = opts.secrets.getEventSecret(source.id);
    if (!secret) throw new HttpError(401, "hook_secret", "这个事件源没有配置 Webhook 密钥。");
    const rawBytes = await readBoundedBody(c.req.raw, MAX_HOOK_BYTES, "Webhook 请求体不能超过 1MB。");
    const folio = c.req.header("x-folio-signature-256");
    const hub = c.req.header("x-hub-signature-256");
    const authorization = c.req.header("authorization");
    if (!signatureOk(secret, rawBytes, folio) && !signatureOk(secret, rawBytes, hub) && !bearerOk(secret, authorization)) {
      throw new HttpError(401, "bad_signature", "Webhook 签名无效。");
    }
    const raw = rawBytes.toString("utf8");
    let parsed: unknown = null;
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw new HttpError(400, "bad_json", "Webhook 请求体不是合法的 JSON。");
      }
    }
    const normalized = getEventAdapter(source.source_type).normalize(c.req.raw.headers, raw, parsed);
    const deliveryId = normalized.deliveryId;
    const replay = existingDelivery(opts.store, sourceNamespace(source.id, source.source_type), deliveryId);
    if (replay) return c.json(presentExternalEventIngest(replay));
    if ("ignored" in normalized) {
      return c.json(presentExternalEventIngest(recordIgnoredInbound(opts.store, {
        sourceId: source.id,
        sourceType: source.source_type,
        externalKey: `ignored:${deliveryId ?? newId("raw")}`,
        deliveryId,
        eventType: "ignored",
        title: normalized.reason,
        body: "",
        externalUrl: "",
        author: "",
        labels: [],
        priority: null,
        projectId: null,
        templateId: null,
        autoStart: null,
        payload: parsed ?? {},
      }, normalized.reason)));
    }
    const input: InboundEventInput = {
      sourceId: source.id,
      sourceType: source.source_type,
      externalKey: normalized.externalKey,
      deliveryId: normalized.deliveryId,
      eventType: normalized.eventType,
      title: normalized.title,
      body: normalized.body,
      externalUrl: normalized.externalUrl,
      author: normalized.author,
      labels: normalized.labels,
      priority: normalized.priority ?? null,
      projectId: normalized.projectId ?? null,
      templateId: normalized.templateId ?? null,
      autoStart: normalized.autoStart ?? null,
      payload: normalized.payload,
    };
    return c.json(presentExternalEventIngest(await ingestExternalEvent(opts.store, opts.engine, input)));
  });
}