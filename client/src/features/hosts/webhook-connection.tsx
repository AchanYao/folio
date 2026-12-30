import { useState, type FormEvent } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { copyText, notify } from "@/components/ui/feedback";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

export type WebhookTargetWrite = {
  driverType: "webhook";
  name: string;
  url?: string;
  signingSecret?: string;
  customHeaders?: Record<string, unknown>;
  payloadTemplate?: Record<string, unknown> | null;
  configGeneration?: number;
  rotateSecret?: boolean;
};
export type WrittenTarget = { connection: ConnectionDto; signingSecret?: string };

function jsonObject(value: string): Record<string, unknown> {
  const result: unknown = JSON.parse(value);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new SyntaxError();
  return result as Record<string, unknown>;
}

export function WebhookConnectionForm({ connection, disabled, onSave, onCancel }: {
  connection?: ConnectionDto;
  disabled: boolean;
  onSave: (input: WebhookTargetWrite) => void;
  onCancel: () => void;
}) {
  const t = useTranslator();
  const [name, setName] = useState(connection?.name ?? "");
  const [url, setUrl] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [headers, setHeaders] = useState("");
  const [template, setTemplate] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const config = connection?.webhookConfig;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (disabled) return;
    let customHeaders: WebhookTargetWrite["customHeaders"];
    let payloadTemplate: WebhookTargetWrite["payloadTemplate"];
    try {
      customHeaders = headers.trim() ? jsonObject(headers) : undefined;
      payloadTemplate = template === undefined ? undefined : template.trim() ? jsonObject(template) : null;
    } catch {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onSave({ driverType: "webhook", name, url: url.trim() || undefined, signingSecret: signingSecret || undefined,
      customHeaders, payloadTemplate, configGeneration: config?.configGeneration });
  };
  return <form className="form-grid" onSubmit={submit}>
    <fieldset className="form-grid" disabled={disabled}>
      <Field label={t("name")} required><input required maxLength={40} value={name} onChange={(event) => setName(event.target.value)} /></Field>
      <Field label={t("webhookTargetUrl")} required={!connection} hint={connection?.place}>
        <input type="url" required={!connection} value={url} onChange={(event) => setUrl(event.target.value)} />
      </Field>
      {!connection && <Field label={t("outboundSecretCreateLabel")} hint={t("outboundSecretCreatePlaceholder")}>
        <input type="password" autoComplete="new-password" value={signingSecret} onChange={(event) => setSigningSecret(event.target.value)} />
      </Field>}
      <Disclosure summary={t("webhookTargetAdvanced")} defaultOpen={false}>
        <div className="form-grid">
          <Field label={t("webhookTargetHeaders")} hint={config?.customHeaderNames.join(", ") || t("webhookTargetHeadersHint")}>
            <textarea rows={3} value={headers} onChange={(event) => setHeaders(event.target.value)} />
          </Field>
          <Field label={t("webhookTargetTemplate")} hint={t("webhookTargetTemplateHint")}>
            <textarea rows={4} value={template ?? (config?.payloadTemplate ? JSON.stringify(config.payloadTemplate, null, 2) : "")} onChange={(event) => setTemplate(event.target.value)} />
          </Field>
        </div>
      </Disclosure>
      {invalid && <p className="note bad" role="alert">{t("webhookTargetInvalidJson")}</p>}
      <div className="form-actions">
        <Button type="submit" disabled={disabled}>{t(connection ? "save" : "addHost")}</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
      </div>
    </fieldset>
  </form>;
}

export function WebhookTargetSecret({ secret, onClose }: { secret: string | null; onClose: () => void }) {
  const t = useTranslator();
  return <Dialog open={secret !== null} onOpenChange={(open) => { if (!open) onClose(); }} title={t("outboundSecretOnceTitle")} description={t("outboundSecretOnceBody")}>
    {secret && <div className="stack"><pre className="secret mono">{secret}</pre><div className="detail-actions">
      <Button type="button" onClick={() => void copyText(secret)}>{t("outboundCopySecret")}</Button>
      <Button type="button" variant="outline" onClick={onClose}>{t("outboundSecretAck")}</Button>
    </div></div>}
  </Dialog>;
}

export function WebhookConnectionDetail({ connection, busy, onRun, onDelete, onSecret, error }: {
  connection: ConnectionDto;
  busy: boolean;
  onRun: (action: () => Promise<void>) => Promise<void>;
  onDelete: () => void;
  onSecret: (secret: string) => void;
  error: DisplayText | null;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [dialog, setDialog] = useState<"edit" | "delete" | "rotate" | null>(null);
  const [editSnapshot, setEditSnapshot] = useState<ConnectionDto | null>(null);
  const [result, setResult] = useState<{ ok: boolean; httpStatus: number | null; durationMs: number | null } | null>(null);
  const endpoint = `/api/connections/${connection.id}`;
  const errorNote = error ? <p className="note bad" role="alert">{display(error, language)}</p> : null;
  const save = (body: WebhookTargetWrite) => void onRun(async () => {
    const changed = await api.request<WrittenTarget>(endpoint, { method: "PATCH", body: JSON.stringify(body) });
    setDialog(null);
    setEditSnapshot(null);
    if (changed.signingSecret) onSecret(changed.signingSecret);
  });
  return <div className="stack">
    <div className="host-card-head">
      <div><div className="chips"><strong className="host-name">{connection.name}</strong><Badge tone="neutral">Webhook</Badge></div>
        <p className="tiny break">{connection.place}</p></div>
      <div className="detail-actions">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void onRun(async () => {
          setResult(await api.request<typeof result>(`${endpoint}/test`, { method: "POST", body: "{}" }));
        })}>{t("outboundTestSend")}</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => { setEditSnapshot(connection); setDialog("edit"); }}>{t("edit")}</Button>
        <Button type="button" variant="danger" disabled={busy} onClick={() => setDialog("delete")}>{t("delete")}</Button>
      </div>
    </div>
    <p className="tiny">{t("webhookTargetCapabilities")}</p>
    {result && <p className={result.ok ? "note tabular-nums" : "note bad tabular-nums"} role={result.ok ? "status" : "alert"}>
      {t(result.ok ? "webhookTargetTestOk" : "webhookTargetTestFailed")}{result.httpStatus !== null && <> · HTTP {result.httpStatus}</>}{result.durationMs !== null && <> · {result.durationMs} ms</>}
    </p>}
    <Dialog open={dialog === "edit"} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }} title={t("webhookTargetEdit")}>
      {errorNote}
      {editSnapshot && <WebhookConnectionForm connection={editSnapshot} disabled={busy} onSave={save} onCancel={() => setDialog(null)} />}
      <Button type="button" variant="outline" disabled={busy} onClick={() => setDialog("rotate")}>{t("webhookTargetRotate")}</Button>
    </Dialog>
    <Dialog open={dialog === "rotate"} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }} title={t("outboundRotateConfirmTitle", connection.name)} description={t("outboundRotateConfirmBody")}>
      {errorNote}
      <div className="form-actions">
        <Button type="button" disabled={busy || !editSnapshot} onClick={() => editSnapshot && save({ driverType: "webhook", name: editSnapshot.name,
          configGeneration: editSnapshot.webhookConfig?.configGeneration, rotateSecret: true })}>{t("outboundRotateConfirmAction")}</Button>
        <Button type="button" variant="ghost" onClick={() => setDialog("edit")}>{t("cancel")}</Button>
      </div>
    </Dialog>
    <Dialog open={dialog === "delete"} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }} title={t("webhookTargetDelete", connection.name)} description={t("hostDeleteHint")}>
      {errorNote}
      <div className="form-actions">
        <Button type="button" variant="danger" disabled={busy} onClick={() => void onRun(async () => {
          await api.request(endpoint, { method: "DELETE" });
          notify(message("hostDeleted"));
          onDelete();
          setDialog(null);
        })}>{t("delete")}</Button>
        <Button type="button" variant="ghost" onClick={() => setDialog(null)}>{t("cancel")}</Button>
      </div>
    </Dialog>
  </div>;
}
