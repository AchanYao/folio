import type { RoutingRule } from "@shared/dto/events.js";
import { renderError, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import { httpError } from "../errors.js";

const RULE_KEYS: Record<string, true> = { match: true, action: true, projectId: true, templateId: true, autoStart: true };
const MATCH_KEYS: Record<string, true> = {
  eventTypes: true,
  labelsAny: true,
  authors: true,
  titleContains: true,
  priorities: true,
  payloadEquals: true,
};
const PATH_PART = /^[A-Za-z0-9_-]+$/;

function forbiddenPath(part: string): boolean {
  return part === "__proto__" || part === "constructor" || part === "prototype";
}

type RuleEvent = {
  eventType: string;
  title: string;
  author?: string;
  labels: string[];
  priority: string | null;
  payload: unknown;
  derivedMeta?: Record<string, string | number | boolean>;
};

export function parseRoutingRules(value: unknown): RoutingRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw httpError(400, "bad_rules", "event_route.rules_list_required");
  if (value.length > 50) throw httpError(400, "bad_rules", "event_route.rules_too_many");
  return value.map((item) => parseRule(item, true));
}

export function readRoutingRules(raw: string): RoutingRule[] {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const rules: RoutingRule[] = [];
  for (const item of value) {
    try {
      rules.push(parseRule(item, false));
    } catch {
      continue;
    }
  }
  return rules;
}

export function ruleMatches(rule: RoutingRule, event: RuleEvent): boolean {
  const match = rule.match;
  if (!match) return true;
  if (match.eventTypes && match.eventTypes.length > 0 && !match.eventTypes.includes(event.eventType)) return false;
  if (match.labelsAny && match.labelsAny.length > 0 && !match.labelsAny.some((label) => event.labels.includes(label))) return false;
  if (match.authors && match.authors.length > 0) {
    const author = event.author ?? "";
    if (!author || !match.authors.includes(author)) return false;
  }
  if (match.titleContains && !event.title.includes(match.titleContains)) return false;
  if (match.priorities && match.priorities.length > 0) {
    const fromPayload = payloadPriority(event.payload);
    const hit = (event.priority && match.priorities.includes(event.priority)) || (fromPayload && match.priorities.includes(fromPayload));
    if (!hit) return false;
  }
  if (match.payloadEquals) {
    const matchPayload = buildMatchPayload(event.payload, event.derivedMeta);
    for (const [path, expected] of Object.entries(match.payloadEquals)) {
      if (!Object.is(readPayloadPath(matchPayload, path), expected)) return false;
    }
  }
  return true;
}

function parseRule(item: unknown, strict: boolean): RoutingRule {
  if (!item || typeof item !== "object" || Array.isArray(item)) fail(strict, "event_route.rule_malformed");
  const record = item as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (RULE_KEYS[key] !== true) fail(strict, "event_route.rule_unknown_field", { field: key });
  }
  const rule: RoutingRule = {};
  if (record.match !== undefined) rule.match = parseMatch(record.match, strict);
  if (record.action !== undefined) rule.action = actionOf(record.action, strict);
  if (record.projectId !== undefined) rule.projectId = boundedText(record.projectId, "项目", 1, 80, strict);
  if (record.templateId !== undefined) rule.templateId = boundedText(record.templateId, "模板", 1, 80, strict);
  if (record.autoStart !== undefined) {
    if (typeof record.autoStart !== "boolean") fail(strict, "project.auto_start_boolean");
    rule.autoStart = record.autoStart;
  }
  return rule;
}

function parseMatch(value: unknown, strict: boolean): NonNullable<RoutingRule["match"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(strict, "event_route.match_malformed");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (MATCH_KEYS[key] !== true) fail(strict, "event_route.match_unknown_field", { field: key });
  }
  const match: NonNullable<RoutingRule["match"]> = {};
  if (record.eventTypes !== undefined) match.eventTypes = ruleStringList(record.eventTypes, "事件类型", strict);
  if (record.labelsAny !== undefined) match.labelsAny = ruleStringList(record.labelsAny, "标签", strict);
  if (record.authors !== undefined) match.authors = ruleStringList(record.authors, "作者", strict);
  if (record.titleContains !== undefined) match.titleContains = boundedText(record.titleContains, "标题包含", 1, 200, strict);
  if (record.priorities !== undefined) match.priorities = ruleStringList(record.priorities, "优先级", strict);
  if (record.payloadEquals !== undefined) match.payloadEquals = payloadEquals(record.payloadEquals, strict);
  return match;
}

function actionOf(value: unknown, strict: boolean): NonNullable<RoutingRule["action"]> {
  if (value === "create_or_update" || value === "comment_only" || value === "ignore") return value;
  fail(strict, "event_route.action_invalid");
}

function ruleStringList(value: unknown, label: string, strict: boolean): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) fail(strict, "event_route.list_required", { label });
  if (value.length > 20) fail(strict, "event_route.list_too_many", { label });
  const items = value.map((item) => {
    const trimmed = item.trim();
    if (trimmed.length > 200) fail(strict, "field.too_long", { label });
    return trimmed;
  }).filter((item) => item.length > 0);
  if (items.length === 0) fail(strict, "event_route.list_empty", { label });
  return items;
}

function boundedText(value: unknown, label: string, min: number, max: number, strict: boolean): string {
  if (typeof value !== "string") fail(strict, "field.must_be_text", { label });
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) fail(strict, "event_route.text_length", { label });
  return trimmed;
}

function payloadEquals(value: unknown, strict: boolean): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(strict, "event_route.payload_equals_object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) fail(strict, "event_route.payload_equals_empty");
  if (keys.length > 10) fail(strict, "event_route.payload_equals_too_many");
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    assertPath(key, strict);
    const item = record[key];
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
      fail(strict, "event_route.payload_equals_value");
    }
    if (typeof item === "string" && item.length > 200) fail(strict, "event_route.payload_equals_long");
    if (typeof item === "number" && !Number.isFinite(item)) fail(strict, "event_route.payload_equals_number");
    out[key] = item;
  }
  return out;
}

function assertPath(path: string, strict: boolean): void {
  if (!path || path.length > 200 || path.startsWith(".") || path.endsWith(".") || path.includes("..")) {
    fail(strict, "event_route.payload_equals_path");
  }
  for (const part of path.split(".")) {
    if (!PATH_PART.test(part) || forbiddenPath(part)) fail(strict, "event_route.payload_equals_path");
  }
}

function payloadPriority(payload: unknown): string | null {
  const record = asRecord(payload);
  const value = record?.priority;
  if (typeof value === "string" && value.trim()) return value.trim();
  const nested = asRecord(value);
  const name = nested?.name;
  return typeof name === "string" && name.trim() ? name.trim() : null;
}

function buildMatchPayload(
  payload: unknown,
  derivedMeta?: Record<string, string | number | boolean>,
): unknown {
  if (!derivedMeta) return payload;
  const folio = Object.assign(Object.create(null) as Record<string, string | number | boolean>, derivedMeta);
  const base = asRecord(payload);
  if (!base) return { folio };
  return { ...base, folio };
}

function readPayloadPath(payload: unknown, path: string): unknown {
  let current: unknown = payload;
  for (const part of path.split(".")) {
    if (forbiddenPath(part)) return undefined;
    const record = asRecord(current);
    if (!record || !Object.hasOwn(record, part)) return undefined;
    current = record[part];
  }
  return current;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function fail(strict: boolean, key: ErrorKey, params?: ErrorParams): never {
  if (!strict) throw new Error(renderError(key, "zh", params));
  throw httpError(400, "bad_rules", key, params);
}
