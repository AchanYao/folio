import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { newId } from "../../crypto.js";
import {
  existingDelivery,
  ingestExternalEvent,
  recordAcknowledgedInbound,
  recordIgnoredInbound,
  sourceNamespace,
  type InboundEventInput,
} from "../../domain/events.js";
import { httpError } from "../../errors.js";
import { getEventAdapter } from "../../events/adapters.js";
import { MAX_HOOK_BYTES, readBoundedBody } from "../../http-body.js";
import { presentExternalEventIngest } from "../present.js";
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
    if (!source) throw httpError(404, "not_found", "event.source_not_found");
    if (source.enabled !== 1) throw httpError(403, "source_disabled", "event.source_disabled");
    const secret = opts.secrets.getEventSecret(source.id);
    if (!secret) throw httpError(401, "hook_secret", "event.no_webhook_secret");
    const rawBytes = await readBoundedBody(c.req.raw, MAX_HOOK_BYTES, httpError(413, "too_large", "body.webhook_too_large"));
    const folio = c.req.header("x-folio-signature-256");
    const hub = c.req.header("x-hub-signature-256");
    const authorization = c.req.header("authorization");
    if (!signatureOk(secret, rawBytes, folio) && !signatureOk(secret, rawBytes, hub) && !bearerOk(secret, authorization)) {
      throw httpError(401, "bad_signature", "event.bad_signature");
    }
    const raw = rawBytes.toString("utf8");
    let parsed: unknown = null;
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw httpError(400, "bad_json", "body.webhook_invalid_json");
      }
    }
    const normalized = getEventAdapter(source.source_type).normalize(c.req.raw.headers, raw, parsed);
    const deliveryId = normalized.deliveryId;
    const replay = existingDelivery(opts.store, sourceNamespace(source.id, source.source_type), deliveryId);
    if (replay) return c.json(presentExternalEventIngest(replay));
    if ("acknowledged" in normalized) {
      return c.json(presentExternalEventIngest(recordAcknowledgedInbound(opts.store, {
        sourceId: source.id,
        sourceType: source.source_type,
        externalKey: normalized.externalKey,
        deliveryId,
        eventType: normalized.eventType,
        title: normalized.title,
        body: normalized.body,
        externalUrl: normalized.externalUrl,
        author: normalized.author,
        labels: [],
        priority: null,
        projectId: null,
        templateId: null,
        autoStart: null,
        payload: normalized.payload,
      })));
    }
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
      defaultAction: normalized.defaultAction,
      derivedMeta: normalized.derivedMeta,
      payload: normalized.payload,
    };
    return c.json(presentExternalEventIngest(await ingestExternalEvent(opts.store, opts.engine, input)));
  });
}