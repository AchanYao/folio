import type { RoutingRule } from "@shared/types.js";
import { HttpError } from "../errors.js";

const RULE_KEYS: Record<string, true> = { match: true, action: true, projectId: true, templateId: true, autoStart: true };
const MATCH_KEYS: Record<string, true> = {
  eventTypes: true,
  labelsAny: true,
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
  labels: string[];
  priority: string | null;
  payload: unknown;
};

export function parseRoutingRules(value: unknown): RoutingRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "bad_rules", "路由规则需要是列表。");
  if (value.length > 50) throw new HttpError(400, "bad_rules", "路由规则太多。");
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
  if (match.titleContains && !event.title.includes(match.titleContains)) return false;
  if (match.priorities && match.priorities.length > 0) {
    const fromPayload = payloadPriority(event.payload);
    const hit = (event.priority && match.priorities.includes(event.priority)) || (fromPayload && match.priorities.includes(fromPayload));
    if (!hit) return false;
  }
  if (match.payloadEquals) {
    for (const [path, expected] of Object.entries(match.payloadEquals)) {
      if (!Object.is(readPayloadPath(event.payload, path), expected)) return false;
    }
  }
  return true;
}

function parseRule(item: unknown, strict: boolean): RoutingRule {
  if (!item || typeof item !== "object" || Array.isArray(item)) fail(strict, "路由规则格式不对。");
  const record = item as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (RULE_KEYS[key] !== true) fail(strict, `路由规则有未知字段 ${key}。`);
  }
  const rule: RoutingRule = {};
  if (record.match !== undefined) rule.match = parseMatch(record.match, strict);
  if (record.action !== undefined) rule.action = actionOf(record.action, strict);
  if (record.projectId !== undefined) rule.projectId = boundedText(record.projectId, "项目", 1, 80, strict);
  if (record.templateId !== undefined) rule.templateId = boundedText(record.templateId, "模板", 1, 80, strict);
  if (record.autoStart !== undefined) {
    if (typeof record.autoStart !== "boolean") fail(strict, "自动启动需要是布尔值。");
    rule.autoStart = record.autoStart;
  }
  return rule;
}

function parseMatch(value: unknown, strict: boolean): NonNullable<RoutingRule["match"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(strict, "路由匹配格式不对。");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (MATCH_KEYS[key] !== true) fail(strict, `路由匹配有未知字段 ${key}。`);
  }
  const match: NonNullable<RoutingRule["match"]> = {};
  if (record.eventTypes !== undefined) match.eventTypes = ruleStringList(record.eventTypes, "事件类型", strict);
  if (record.labelsAny !== undefined) match.labelsAny = ruleStringList(record.labelsAny, "标签", strict);
  if (record.titleContains !== undefined) match.titleContains = boundedText(record.titleContains, "标题包含", 1, 200, strict);
  if (record.priorities !== undefined) match.priorities = ruleStringList(record.priorities, "优先级", strict);
  if (record.payloadEquals !== undefined) match.payloadEquals = payloadEquals(record.payloadEquals, strict);
  return match;
}

function actionOf(value: unknown, strict: boolean): NonNullable<RoutingRule["action"]> {
  if (value === "create_or_update" || value === "comment_only" || value === "ignore") return value;
  fail(strict, "路由动作只能是 create_or_update、comment_only 或 ignore。");
}

function ruleStringList(value: unknown, label: string, strict: boolean): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) fail(strict, `${label}需要是字符串列表。`);
  if (value.length > 20) fail(strict, `${label}太多。`);
  const items = value.map((item) => {
    const trimmed = item.trim();
    if (trimmed.length > 200) fail(strict, `${label}太长。`);
    return trimmed;
  }).filter((item) => item.length > 0);
  if (items.length === 0) fail(strict, `${label}去掉空白后不能是空列表。`);
  return items;
}

function boundedText(value: unknown, label: string, min: number, max: number, strict: boolean): string {
  if (typeof value !== "string") fail(strict, `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) fail(strict, `${label}长度不对。`);
  return trimmed;
}

function payloadEquals(value: unknown, strict: boolean): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(strict, "payloadEquals 需要是对象。");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) fail(strict, "payloadEquals 不能是空对象。");
  if (keys.length > 10) fail(strict, "payloadEquals 字段太多。");
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    assertPath(key, strict);
    const item = record[key];
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
      fail(strict, "payloadEquals 的值只能是字符串、数字或布尔值。");
    }
    if (typeof item === "string" && item.length > 200) fail(strict, "payloadEquals 的值太长。");
    if (typeof item === "number" && !Number.isFinite(item)) fail(strict, "payloadEquals 的数字必须有限。");
    out[key] = item;
  }
  return out;
}

function assertPath(path: string, strict: boolean): void {
  if (!path || path.length > 200 || path.startsWith(".") || path.endsWith(".") || path.includes("..")) {
    fail(strict, "payloadEquals 的路径不合法。");
  }
  for (const part of path.split(".")) {
    if (!PATH_PART.test(part) || forbiddenPath(part)) fail(strict, "payloadEquals 的路径不合法。");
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

function fail(strict: boolean, message: string): never {
  if (!strict) throw new Error(message);
  throw new HttpError(400, "bad_rules", message);
}
