import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES, type FolioLanguage } from "@shared/dto/common.js";
import type { RoutingRule } from "@shared/dto/events.js";
import { isExternalEventStatus } from "@shared/vocab.js";
import { newId } from "../../crypto.js";
import { dryRunExternalEvent, ingestFromBody } from "../../domain/events.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { assertProjectActive } from "../../default-project.js";
import { httpError } from "../../errors.js";
import { parseRoutingRules, readRoutingRules } from "../../events/rules.js";
import { readJsonObject } from "../../http-body.js";
import { text } from "../../http/validate.js";
import { presentEventSource, presentExternalEvent, presentExternalEventIngest } from "../present.js";
import type { ConnectionSecrets } from "../../secrets.js";
import type { FolioStore } from "../../store/index.js";
import type { EventSourceRow } from "../../store/events.js";

export type EventApiOptions = {
  store: FolioStore;
  secrets: ConnectionSecrets;
  engine: WorkflowEngine;
};

export type EventRouteHooks<E extends { Variables: object }> = {
  beforeSourceMutate?: (c: Context<E>, body: Record<string, unknown>, mergedRow: EventSourceRow) => void;
  beforeIngest?: (c: Context<E>, body: Record<string, unknown>) => { redactTask: boolean };
  dryRunLanguage?: (c: Context<E>) => { language: FolioLanguage; includeTranslations: boolean } | undefined;
};

export function mountEventRoutes<E extends { Variables: object }>(
  app: Hono<E>,
  prefix: string,
  opts: EventApiOptions,
  gate: (c: Context<E>) => void,
  echoSecret: boolean,
  hooks?: EventRouteHooks<E>,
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
    hooks?.beforeSourceMutate?.(c, body, row);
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
    if (!current) throw httpError(404, "not_found", "event.source_not_found");
    const body = await readJson(c);
    const row = sourceRow(opts.store, current, body, new Date().toISOString());
    hooks?.beforeSourceMutate?.(c, body, row);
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
    if (!current) throw httpError(404, "not_found", "event.source_not_found");
    opts.secrets.setEventSecret(current.id, null);
    opts.store.events.deleteEventSource(current.id);
    return c.json({ ok: true });
  });

  app.get(`${prefix}/events`, (c) => {
    gate(c);
    const sourceId = c.req.query("sourceId")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    if (status && !isExternalEventStatus(status)) {
      throw httpError(400, "bad_status", "event.unknown_status");
    }
    const limit = limitOf(c.req.query("limit"));
    const events = opts.store.events.listExternalEvents({ sourceId, status, limit }).map(presentExternalEvent);
    return c.json({ events });
  });

  app.post(`${prefix}/events/ingest`, async (c) => {
    gate(c);
    const body = await readJson(c);
    const ingestPolicy = hooks?.beforeIngest?.(c, body);
    const presented = presentExternalEventIngest(await ingestFromBody(opts.store, opts.engine, body));
    return c.json(ingestPolicy?.redactTask ? { ...presented, task: null } : presented);
  });

  app.post(`${prefix}/events/dry-run`, async (c) => {
    if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) {
      throw httpError(403, "forbidden", "event.stage_token_dry_run");
    }
    gate(c);
    const resolved = hooks?.dryRunLanguage?.(c);
    return c.json(dryRunExternalEvent(
      opts.store,
      await readJson(c),
      resolved?.language,
      resolved ? { includeTranslations: resolved.includeTranslations } : undefined,
    ));
  });
}

function sourceRow(store: FolioStore, current: EventSourceRow | null, body: Record<string, unknown>, now: string): EventSourceRow {
  const name = body.name === undefined && current ? current.name : text(body.name, "事件源名称", 1, 80);
  const sourceType = body.sourceType === undefined && current ? current.source_type : text(body.sourceType, "来源类型", 1, 40);
  const enabled = body.enabled === undefined ? (current ? current.enabled : 1) : flag(body.enabled, "启用") ;
  const defaultProjectId = body.defaultProjectId === undefined
    ? current?.default_project_id ?? null
    : refId(store, body.defaultProjectId, "project", current?.default_project_id ?? null);
  const defaultTemplateId = body.defaultTemplateId === undefined
    ? current?.default_template_id ?? null
    : refId(store, body.defaultTemplateId, "template");
  const autoStart = body.autoStart === undefined ? (current ? current.auto_start : 0) : flag(body.autoStart, "自动启动");
  const routing = body.routingRules === undefined && current ? current.routing_rules_json : JSON.stringify(checkedRules(store, body.routingRules, current));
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

function checkedRules(store: FolioStore, value: unknown, current: EventSourceRow | null): RoutingRule[] {
  const rules = parseRoutingRules(value);
  const retainedProjectIds = new Set(
    current
      ? readRoutingRules(current.routing_rules_json)
        .map((rule) => rule.projectId)
        .filter((id): id is string => Boolean(id))
      : [],
  );
  for (const rule of rules) {
    if (rule.projectId) {
      const project = store.tasks.getProject(rule.projectId);
      if (!project) throw httpError(400, "bad_project", "event.routing_project_missing");
      if (!retainedProjectIds.has(rule.projectId)) assertProjectActive(project);
    }
    if (rule.templateId && !store.templates.getWorkflowTemplate(rule.templateId)) throw httpError(400, "bad_template", "event.routing_template_missing");
  }
  return rules;
}

function refId(store: FolioStore, value: unknown, kind: "project" | "template", retainedProjectId?: string | null): string | null {
  if (value == null || value === "") return null;
  const id = text(value, kind === "project" ? "默认项目" : "默认模板", 1, 80);
  if (kind === "project") {
    const project = store.tasks.getProject(id);
    if (!project) throw httpError(400, "bad_project", "project.not_found");
    if (id !== retainedProjectId) assertProjectActive(project);
  }
  if (kind === "template") {
    if (!store.templates.getWorkflowTemplate(id)) throw httpError(400, "bad_template", "template.not_found");
    if (store.templates.listWorkflowStages(id).length === 0) throw httpError(400, "empty_template", "template.no_stages_default");
  }
  return id;
}

function limitOf(value: string | undefined): number {
  if (!value) return 50;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) throw httpError(400, "bad_limit", "event.limit_range");
  return parsed;
}



function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function flag(value: unknown, label: string): number {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value ? 1 : 0;
}
