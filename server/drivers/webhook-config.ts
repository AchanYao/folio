import { randomBytes } from "node:crypto";
import { capabilitiesForDriver } from "@shared/dto/execution-driver.js";
import type { ConnectionDto } from "@shared/dto/connection.js";
import type { WebhookBoundConfig } from "../domain/ports/webhook-execution.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { text } from "../http/validate.js";
import { validateOutboundWebhookUrl, type OutboundWebhookSecurityPolicy } from "../outbound-webhook-security.js";
import { redactSensitiveText, withLiteralRedactionValues } from "../redact.js";
import type { ConnectionSecrets, WebhookDriverSecret } from "../secrets.js";
import type { ConnectionRow } from "../store/connections.js";
import type { FolioStore } from "../store/index.js";
import { parseWebhookDispatch, validGeneration } from "../store/webhook-execution.js";
import { parseDriverHeaders, parsePayloadTemplate } from "./webhook-template.js";

type StoredConfig = { configGeneration: number; hasUrlPathOrQuery: boolean; customHeaderNames: string[]; payloadTemplate: Record<string, unknown> | null };

function parseConfig(row: ConnectionRow): StoredConfig | null {
  try {
    const config = JSON.parse(row.driver_config_json) as StoredConfig | null;
    return config && validGeneration(config.configGeneration) && Array.isArray(config.customHeaderNames) ? config : null;
  } catch {
    return null;
  }
}

export function webhookSecretValues(snapshot: WebhookDriverSecret): string[] {
  const parsed = new URL(snapshot.url);
  return [snapshot.url, parsed.pathname === "/" ? "" : parsed.pathname, parsed.search,
    ...(parsed.search ? [parsed.search.slice(1)] : []), parsed.pathname !== "/" && parsed.search ? `${parsed.pathname}${parsed.search}` : "",
    snapshot.signingSecret, ...Object.values(snapshot.customHeaders)].filter(Boolean);
}

export function webhookConnectionSummary(row: ConnectionRow) {
  const config = parseConfig(row);
  return { id: row.id, name: row.name, driverType: "webhook" as const, transport: "webhook" as const,
    capabilities: capabilitiesForDriver("webhook"), place: `${row.url}${config?.hasUrlPathOrQuery ? "/••••" : ""}`, defaultChatCwd: "" };
}

export class WebhookDriverConfigs {
  needsCollectionOnRunChange = false;

  constructor(private readonly store: FolioStore, private readonly secrets: ConnectionSecrets, private readonly policy: OutboundWebhookSecurityPolicy) {}

  read(id: string): WebhookBoundConfig | null {
    const row = this.store.connections.getConnection(id);
    if (row?.driver_type !== "webhook") return null;
    const config = parseConfig(row);
    if (!config) return null;
    const snapshot = this.secrets.getWebhookDriverGeneration(id, config.configGeneration);
    if (!snapshot) return null;
    const url = validateOutboundWebhookUrl(snapshot.url, this.policy);
    if (!url.ok || url.urlOrigin !== row.url) return null;
    return { ...snapshot, configGeneration: config.configGeneration, payloadTemplate: config.payloadTemplate };
  }

  runSecrets(dispatchJson: string | null | undefined): readonly string[] | null {
    const binding = parseWebhookDispatch(dispatchJson).binding;
    if (!binding) return null;
    const snapshot = this.secrets.getWebhookDriverGeneration(binding.connectionId, binding.configGeneration);
    if (!snapshot) return null;
    try { return withLiteralRedactionValues(this.secrets.allValues(), webhookSecretValues(snapshot)); } catch { return null; }
  }

  view(row: ConnectionRow): ConnectionDto {
    const config = parseConfig(row);
    const hasSigningSecret = Boolean(config && this.secrets.getWebhookDriverGeneration(row.id, config.configGeneration));
    return { ...webhookConnectionSummary(row), url: row.url, hasPassword: false, hasRelayKey: false, watchEnabled: false,
      injectFolioMcp: false, systemPrompt: "", defaultChatCwd: "", connection: "idle", subscription: "none", freshness: "none", observedAt: null,
      retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
      ...(config ? { webhookConfig: { ...config, hasSigningSecret } } : {}) };
  }

  write(body: Record<string, unknown>, current?: ConnectionRow): { connection: ConnectionDto; signingSecret?: string } {
    const id = current?.id ?? newId("con");
    const oldConfig = current ? parseConfig(current) : null;
    const generation = oldConfig?.configGeneration ?? 0;
    if (current && !validGeneration(body.configGeneration)) throw httpError(400, "bad_field", "connection.invalid_webhook_field", { field: "configGeneration" });
    if (current && body.configGeneration !== generation) throw httpError(409, "conflict", "connection.webhook_conflict");
    const previous = this.secrets.getWebhookDriverGeneration(id, generation);
    const rawUrl = body.url ?? previous?.url;
    if (typeof rawUrl !== "string") throw httpError(400, "bad_field", "outbound_webhook.url_invalid");
    const url = validateOutboundWebhookUrl(rawUrl, this.policy);
    if (!url.ok) throw httpError(400, "bad_field", url.errorKey);
    if (body.rotateSecret !== undefined && typeof body.rotateSecret !== "boolean") {
      throw httpError(400, "bad_field", "outbound_webhook.rotate_secret_invalid");
    }
    const explicit = body.signingSecret;
    if (explicit != null && explicit !== "" && (typeof explicit !== "string" || !/^\S{16,200}$/.test(explicit) || [...explicit].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))) {
      throw httpError(400, "bad_field", "outbound_webhook.secret_invalid");
    }
    const returnedSecret = typeof explicit === "string" && explicit ? explicit
      : !current || body.rotateSecret === true ? `whs_${randomBytes(32).toString("base64url")}` : undefined;
    const signingSecret = returnedSecret ?? previous?.signingSecret;
    if (!signingSecret) throw httpError(400, "bad_field", "outbound_webhook.secret_invalid");
    const customHeaders = body.customHeaders === undefined ? previous?.customHeaders ?? {} : parseDriverHeaders(body.customHeaders);
    const snapshot: WebhookDriverSecret = { url: url.url, signingSecret, customHeaders };
    const sensitive = [...webhookSecretValues(snapshot), ...(previous ? webhookSecretValues(previous) : [])];
    const containsSecret = (value: string) => redactSensitiveText(value, sensitive) !== value;
    const config: StoredConfig = { configGeneration: generation + 1, hasUrlPathOrQuery: url.hasUrlPathOrQuery,
      customHeaderNames: Object.keys(customHeaders), payloadTemplate: parsePayloadTemplate(body.payloadTemplate === undefined ? oldConfig?.payloadTemplate ?? null : body.payloadTemplate, containsSecret) };
    const name = body.name === undefined && current ? current.name : text(body.name, "连接名", 1, 40);
    const now = new Date().toISOString();
    const driver_config_json = JSON.stringify(config);
    try {
      this.store.transaction(() => {
        const latest = this.store.connections.getConnection(id);
        if (current ? !latest || latest.driver_type !== "webhook" || parseConfig(latest)?.configGeneration !== generation : latest) {
          throw httpError(409, "conflict", "connection.webhook_conflict");
        }
        this.secrets.stageWebhookDriverGeneration(id, config.configGeneration, snapshot);
        if (latest) this.store.connections.updateConnection(id, { name, url: url.urlOrigin, driver_config_json, updated_at: now });
        else this.store.connections.insertConnection({ id, name, url: url.urlOrigin, transport: "webhook", driver_type: "webhook",
          driver_config_json, relay_security: null, watch_enabled: 0, inject_folio_mcp: 0, system_prompt: "", server_id: null,
          endpoint_generation: 0, created_at: now, updated_at: now });
      });
    } finally {
      // The committed pointer decides what to retain, including after a failed transaction.
      this.collect();
    }
    return { connection: this.view(this.store.connections.getConnection(id)!), ...(returnedSecret ? { signingSecret: returnedSecret } : {}) };
  }

  collect(): void {
    const retained = new Map<string, Set<number>>();
    const add = (id: string, generation: number) => {
      let generations = retained.get(id);
      if (!generations) retained.set(id, generations = new Set());
      generations.add(generation);
    };
    for (const row of this.store.connections.listConnections()) {
      if (row.driver_type !== "webhook") continue;
      const config = parseConfig(row);
      if (config) add(row.id, config.configGeneration);
    }
    this.needsCollectionOnRunChange = false;
    for (const raw of this.store.runs.listLiveWebhookDispatchBindings()) {
      const binding = parseWebhookDispatch(raw).binding;
      if (binding && !retained.get(binding.connectionId)?.has(binding.configGeneration)) {
        this.needsCollectionOnRunChange = true;
        add(binding.connectionId, binding.configGeneration);
      }
    }
    this.secrets.reconcileWebhookDrivers(retained);
  }
}
