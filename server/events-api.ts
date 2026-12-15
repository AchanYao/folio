import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES, type RoutingRule } from "@shared/types.js";
import { isExternalEventStatus } from "@shared/vocab.js";
import type { FolioVariables, DeskAgentActor } from "./actors.js";
import { newId } from "./crypto.js";
import type { DeskStore } from "./store/index.js";
import type { EventSourceRow } from "./store/events.js";
import { dryRunExternalEvent, existingDelivery, ingestExternalEvent, ingestFromBody, recordIgnoredInbound, sourceNamespace, type InboundEventInput } from "./domain/events.js";
import type { WorkflowEngine } from "./domain/workflow.js";
import { HttpError } from "./errors.js";
import { text } from "./http/validate.js";
import { getEventAdapter } from "./events/adapters.js";
import { parseRoutingRules } from "./events/rules.js";
import { MAX_HOOK_BYTES, readBoundedBody, readJsonObject } from "./http-body.js";
import { presentEventSource, presentExternalEvent, presentExternalEventIngest } from "./present.js";
import type { ConnectionSecrets } from "./secrets.js";

export type EventApiOptions = {
  store: DeskStore;
  secrets: ConnectionSecrets;
  engine: WorkflowEngine;
};

export function mountHumanEventApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: EventApiOptions,
  human: (c: Context<E>) => { name: string },
): void {
  mountEventRoutes(app, "/api", opts, (c) => {
    human(c);
  }, true);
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

export function mountAgentEventRoutes<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: EventApiOptions,
  admin: (c: Context<E>) => DeskAgentActor,
): void {
  mountEventRoutes(app, "/api/agent/v1", opts, (c) => {
    admin(c);
  }, false);
}

function mountEventRoutes<E extends { Variables: object }>(
  app: Hono<E>,
  prefix: string,
  opts: EventApiOptions,
  gate: (c: Context<E>) => void,
  echoSecret: boolean,
): void {
  app.get(`${prefix}/event-sources`, (c) => {
    gate(c);
    return c.json({ sources: opts.store.events.listEventSources().map((row) => presentEventSource(row, opts.secrets.hasEventSecret(row.id))) });
  });

  app.post(`${prefix}/event-sources`, async (c) => {
    gate(c);
    const body = await readJson(c);
    const now = new Date().toISOString();
    const row = sourceRow(opts.store, null, body, now);
    const secret = revealSecret(body, true);
    opts.store.events.insertEventSource(row);
    if (secret.stored !== undefined) opts.secrets.setEventSecret(row.id, secret.stored);
    const source = presentEventSource(row, opts.secrets.hasEventSecret(row.id));
    if (echoSecret && secret.reveal) return c.json({ source, webhookSecret: secret.reveal }, 201);
    return c.json({ source }, 201);
  });

  app.patch(`${prefix}/event-sources/:id`, async (c) => {
    gate(c);
    const current = opts.store.events.getEventSource(c.req.param("id"));
    if (!current) throw new HttpError(404, "not_found", "事件源不存在。");
    const body = await readJson(c);
    const row = sourceRow(opts.store, current, body, new Date().toISOString());
    const secret = revealSecret(body, false);
    opts.store.events.updateEventSource(row);
    if (secret.stored !== undefined) opts.secrets.setEventSecret(row.id, secret.stored);
    const source = presentEventSource(row, opts.secrets.hasEventSecret(row.id));
    if (echoSecret && secret.reveal) return c.json({ source, webhookSecret: secret.reveal });
    return c.json({ source });
  });

  app.delete(`${prefix}/event-sources/:id`, (c) => {
    gate(c);
    const current = opts.store.events.getEventSource(c.req.param("id"));
    if (!current) throw new HttpError(404, "not_found", "事件源不存在。");
    opts.secrets.setEventSecret(current.id, null);
    opts.store.events.deleteEventSource(current.id);
    return c.json({ ok: true });
  });

  app.get(`${prefix}/events`, (c) => {
    gate(c);
    const sourceId = c.req.query("sourceId")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    if (status && !isExternalEventStatus(status)) {
      throw new HttpError(400, "bad_status", "不认识的事件状态。");
    }
    const limit = limitOf(c.req.query("limit"));
    const events = opts.store.events.listExternalEvents({ sourceId, status, limit }).map(presentExternalEvent);
    return c.json({ events });
  });

  app.post(`${prefix}/events/ingest`, async (c) => {
    gate(c);
    const body = await readJson(c);
    return c.json(presentExternalEventIngest(await ingestFromBody(opts.store, opts.engine, body)));
  });

  app.post(`${prefix}/events/dry-run`, async (c) => {
    if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) {
      throw new HttpError(403, "forbidden", "阶段令牌不能试运行外部事件。");
    }
    gate(c);
    return c.json(dryRunExternalEvent(opts.store, await readJson(c)));
  });
}

function sourceRow(store: DeskStore, current: EventSourceRow | null, body: Record<string, unknown>, now: string): EventSourceRow {
  const name = body.name === undefined && current ? current.name : text(body.name, "事件源名称", 1, 80);
  const sourceType = body.sourceType === undefined && current ? current.source_type : text(body.sourceType, "来源类型", 1, 40);
  const enabled = body.enabled === undefined ? (current ? current.enabled : 1) : flag(body.enabled, "启用") ;
  const defaultProjectId = body.defaultProjectId === undefined
    ? current?.default_project_id ?? null
    : refId(store, body.defaultProjectId, "project");
  const defaultTemplateId = body.defaultTemplateId === undefined
    ? current?.default_template_id ?? null
    : refId(store, body.defaultTemplateId, "template");
  const autoStart = body.autoStart === undefined ? (current ? current.auto_start : 0) : flag(body.autoStart, "自动启动");
  const routing = body.routingRules === undefined && current ? current.routing_rules_json : JSON.stringify(checkedRules(store, body.routingRules));
  return {
    id: current?.id ?? newId("src"),
    name,
    source_type: sourceType,
    enabled,
    default_project_id: defaultProjectId,
    default_template_id: defaultTemplateId,
    auto_start: autoStart,
    routing_rules_json: routing,
    created_at: current?.created_at ?? now,
    updated_at: now,
  };
}

function revealSecret(body: Record<string, unknown>, create: boolean): { stored: string | null | undefined; reveal: string | null } {
  if (!Object.hasOwn(body, "webhookSecret")) {
    if (!create) return { stored: undefined, reveal: null };
    const generated = `whs_${randomBytes(24).toString("base64url")}`;
    return { stored: generated, reveal: generated };
  }
  const value = body.webhookSecret;
  if (value == null || value === "") return { stored: null, reveal: null };
  const secret = text(value, "Webhook 密钥", 1, 200);
  return { stored: secret, reveal: secret };
}

function checkedRules(store: DeskStore, value: unknown): RoutingRule[] {
  const rules = parseRoutingRules(value);
  for (const rule of rules) {
    if (rule.projectId && !store.tasks.getProject(rule.projectId)) throw new HttpError(400, "bad_project", "路由项目不存在。");
    if (rule.templateId && !store.templates.getWorkflowTemplate(rule.templateId)) throw new HttpError(400, "bad_template", "路由模板不存在。");
  }
  return rules;
}

function refId(store: DeskStore, value: unknown, kind: "project" | "template"): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "project" ? "默认项目" : "默认模板", 1, 80);
  if (kind === "project" && !store.tasks.getProject(id)) throw new HttpError(400, "bad_project", "项目不存在。");
  if (kind === "template") {
    if (!store.templates.getWorkflowTemplate(id)) throw new HttpError(400, "bad_template", "流程模板不存在。");
    if (store.templates.listWorkflowStages(id).length === 0) throw new HttpError(400, "empty_template", "流程模板没有阶段，不能设为默认。");
  }
  return id;
}

function limitOf(value: string | undefined): number {
  if (!value) return 50;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) throw new HttpError(400, "bad_limit", "limit 必须是 1 到 200 的整数。");
  return parsed;
}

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

function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function flag(value: unknown, label: string): number {
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
  return value ? 1 : 0;
}
