import { validateHeaderValue } from "node:http";
import { httpError } from "../errors.js";

const VAR = /{{\s*([\w.]+)\s*}}/g;
const VARIABLES = new Set([
  "schemaVersion", "event", "deliveryId", "occurredAt", "driver", "task.id", "task.title", "task.projectId", "task.projectName",
  "task.status", "task.priority", "task.external.ref", "task.external.url", "task.external.sourceId",
  "stage.id", "stage.name", "stage.position", "stage.attempt", "stage.prompt", "stage.role.id", "stage.role.name", "stage.role.systemPrompt",
  "run.id", "run.attempt", "run.startedAt", "callback.baseUrl", "callback.token", "callback.contextUrl", "callback.commentsUrl",
  "callback.evidenceUrl", "callback.reviewBriefUrl", "callback.deliverUrl", "callback.rejectUrl", "callback.mcpUrl",
]);
const RESERVED = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "user-agent"]);

function invalid(field: string): never {
  throw httpError(400, "bad_field", "connection.invalid_webhook_field", { field });
}

export function parseDriverHeaders(raw: unknown): Record<string, string> {
  if (raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return invalid("customHeaders");
  const pairs = Object.entries(raw);
  if (pairs.length > 10) return invalid("customHeaders");
  const entries = new Map<string, string>();
  for (const [rawName, value] of pairs) {
    const name = rawName.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/.test(name) || RESERVED.has(name) || name.startsWith("proxy-")
      || name.startsWith("x-folio-") || entries.has(name) || typeof value !== "string" || !value || value.length > 2000) {
      return invalid("customHeaders");
    }
    try { validateHeaderValue(name, value); } catch { return invalid("customHeaders"); }
    entries.set(name, value);
  }
  return Object.fromEntries(entries);
}

export function parsePayloadTemplate(raw: unknown, containsSecret: (text: string) => boolean): Record<string, unknown> | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Buffer.byteLength(JSON.stringify(raw)) > 8192) return invalid("payloadTemplate");
  function check(value: unknown, depth: number): void {
    if (depth > 8) invalid("payloadTemplate");
    if (typeof value === "string") {
      const literal = value.replace(VAR, (_match, name: string) => VARIABLES.has(name) ? "" : invalid("payloadTemplate"));
      if (literal.includes("{{") || containsSecret(literal)) invalid("payloadTemplate");
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (containsSecret(key)) invalid("payloadTemplate");
        check(child, depth + 1);
      }
    }
  }
  check(raw, 1);
  return raw as Record<string, unknown>;
}

export function renderPayload(template: Record<string, unknown>, envelope: Record<string, unknown>): Record<string, unknown> {
  function render(value: unknown): unknown {
    if (typeof value === "string") return value.replace(VAR, (_match, name: string) => {
      let current: unknown = envelope;
      for (const part of name.split(".")) {
        if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) return "";
        current = (current as Record<string, unknown>)[part];
      }
      return typeof current === "string" || typeof current === "number" || typeof current === "boolean" ? String(current) : "";
    });
    if (Array.isArray(value)) return value.map(render);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child)]));
    return value;
  }
  return render(template) as Record<string, unknown>;
}
