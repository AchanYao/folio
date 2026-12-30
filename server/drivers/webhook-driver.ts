import { capabilitiesForDriver, validateExecutionEnvironment, type DriverDispatchMetaDto } from "@shared/dto/execution-driver.js";
import { newId } from "../crypto.js";
import { UNSUPPORTED_DIAGNOSTIC, type DriverHttpOutcome, type ExecutionDriver } from "../domain/ports/execution-driver.js";
import { httpError } from "../errors.js";
import { createPinnedSignedHttpPost } from "../outbound-webhook-security.js";
import { redactSensitiveText, withLiteralRedactionValues } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import { webhookSecretValues, type WebhookDriverConfigs } from "./webhook-config.js";
import { renderPayload } from "./webhook-template.js";

type Options = Parameters<typeof createPinnedSignedHttpPost>[0];

export function webhookDriver(store: FolioStore, configs: WebhookDriverConfigs, demo: boolean, options: Options): ExecutionDriver {
  const post = createPinnedSignedHttpPost(options);
  return {
    type: "webhook",
    capabilities: capabilitiesForDriver("webhook"),
    validateStageEnvironment: (input) => validateExecutionEnvironment("webhook", input),
    isTargetReady(connectionId) { return store.connections.getConnection(connectionId)?.driver_type === "webhook"; },
    dispatchStage(_input, runtime) {
      return runtime.webhook(async (snapshot): Promise<DriverHttpOutcome> => {
        const { url, signingSecret, customHeaders, payloadTemplate, envelope, deliveryId, dispatchedAt, signal } = snapshot;
        const body = payloadTemplate ? renderPayload(payloadTemplate, envelope) : envelope;
        const result = await post({ url, signingSecret, customHeaders, eventType: "stage.dispatch", deliveryId, execution: true,
          bodyBytes: Buffer.from(JSON.stringify(body)), timestampSeconds: Math.floor(Date.parse(dispatchedAt) / 1000), signal });
        const code = result.status ?? 0;
        const state = result.ok ? "accepted" : result.deliveryPhase === "pre_connect" || (code >= 300 && code < 400) ? "not_sent"
          : code >= 400 && code < 500 ? "rejected" : "unknown";
        const secrets = withLiteralRedactionValues(store.knownSecrets(), webhookSecretValues(snapshot));
        const safe = (value: string | null | undefined) => value == null ? null : redactSensitiveText(value, secrets, "callback").slice(0, 128);
        const meta: DriverDispatchMetaDto = { state, deliveryId, dispatchedAt, httpStatus: result.status,
          durationMs: result.durationMs, externalRunId: safe(result.externalRunId), errorSummary: safe(result.errorSummary) };
        return { meta, outcome: state === "accepted" ? { kind: state, value: meta } : { kind: state, reason: meta.errorSummary ?? "Webhook dispatch failed" } };
      });
    },
    reconcileRun: (_run, runtime) => runtime.webhook(),
    async sendContinuation() { return { kind: "unsupported" }; },
    async readTimeoutDiagnostic() { return UNSUPPORTED_DIAGNOSTIC; },
    async testConnection(id) {
      if (demo) throw httpError(403, "demo_outbound_disabled", "outbound_webhook.demo_disabled");
      const config = configs.read(id);
      if (!config) return { ok: false, httpStatus: null, durationMs: null, errorSummary: "Missing Webhook target or credentials" };
      const connection = store.connections.getConnection(id)!;
      const deliveryId = newId("whd");
      const occurredAt = new Date().toISOString();
      const result = await post({ ...config, eventType: "driver.ping", execution: true, deliveryId,
        timestampSeconds: Math.floor(Date.parse(occurredAt) / 1000),
        bodyBytes: Buffer.from(JSON.stringify({ schemaVersion: 1, event: "driver.ping", deliveryId, occurredAt,
          target: { id, name: connection.name } })) });
      return { ok: result.ok, httpStatus: result.status, durationMs: result.durationMs, errorSummary: result.errorSummary };
    },
    onStageDelivered() {},
    onWorkflowTerminal() {},
  };
}
