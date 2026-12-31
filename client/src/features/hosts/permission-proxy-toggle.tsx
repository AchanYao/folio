import { useEffect, useId, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

export function PermissionProxyToggle({
  connection,
  authRequired,
  demo,
  busy,
  onRefresh,
}: {
  connection: ConnectionDto;
  authRequired: boolean;
  demo: boolean;
  busy: boolean;
  onRefresh: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const hintId = useId();
  const checkboxRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [enabled, setEnabled] = useState(Boolean(connection.allowHumanPermissionProxy));
  const [dialogOpen, setDialogOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);

  useEffect(() => {
    setEnabled(Boolean(connection.allowHumanPermissionProxy));
    setError(null);
    setDialogOpen(false);
  }, [connection.id, connection.allowHumanPermissionProxy]);

  const canEnable = authRequired && !demo;

  async function saveToggle(next: boolean) {
    setPending(true);
    setError(null);
    try {
      const saved = await api.request<{ connection: ConnectionDto }>(`/api/connections/${connection.id}`, {
        method: "PATCH",
        body: JSON.stringify({ allowHumanPermissionProxy: next }),
      });
      const updated = Boolean(saved.connection.allowHumanPermissionProxy);
      setEnabled(updated);
      setDialogOpen(false);
      notify(message(updated ? "hostPermProxyEnabledToast" : "hostPermProxyDisabledToast"));
      onRefresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setPending(false);
    }
  }

  function handleChange(next: boolean) {
    if (pending || busy) return;
    if (next) {
      setError(null);
      setDialogOpen(true);
      return;
    }
    void saveToggle(false);
  }

  return (
    <div className="host-perm-proxy">
      <div className="host-perm-proxy-row">
        <label className="tiny choice">
          <input
            ref={checkboxRef}
            type="checkbox"
            checked={enabled}
            aria-describedby={hintId}
            disabled={pending || busy || (!enabled && !canEnable)}
            onChange={(event) => handleChange(event.target.checked)}
          />
          <span>{t("hostPermProxyLabel")}</span>
        </label>
        <Badge tone={enabled ? "primary" : "neutral"}>
          {t(enabled ? "hostPermProxyEnabledBadge" : "hostPermProxyDefaultOff")}
        </Badge>
      </div>
      <p className="tiny host-perm-proxy-hint" id={hintId}>
        {!canEnable && !enabled ? t("hostPermProxyPassphraseGate") : t("hostPermProxyHint")}
      </p>
      {error && !dialogOpen ? <p className="note bad" role="alert">{display(error, language)}</p> : null}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open && !pending) setDialogOpen(false);
        }}
        title={t("hostPermProxyDialogTitle", connection.name)}
        description={t("hostPermProxyDialogDesc")}
        className="hosts-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          checkboxRef.current?.focus();
        }}
      >
        <div className="stack">
          <div className="host-perm-risk-box">
            <ul>
              <li>{t("hostPermProxyRiskHumanOnly")}</li>
              <li>{t("hostPermProxyRiskHold")}</li>
              <li>{t("hostPermProxyRiskAudit")}</li>
            </ul>
          </div>
          {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
          <div className="detail-actions host-perm-dialog-actions">
            <Button ref={cancelRef} type="button" variant="outline" disabled={pending} onClick={() => setDialogOpen(false)}>
              {t("cancel")}
            </Button>
            <Button type="button" variant="default" disabled={pending || !canEnable} onClick={() => { void saveToggle(true); }}>
              {pending ? t("saving") : t("hostPermProxyConfirmEnable")}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
