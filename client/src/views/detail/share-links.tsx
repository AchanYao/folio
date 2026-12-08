import { useState, type FormEvent } from "react";
import type { ShareLinkMeta, SharePreset } from "@shared/share-link";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { copyText } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { errorText } from "@/lib/labels";
import { display, type DisplayText } from "@/lib/messages";
import { shareAudience, sharePageUrl } from "@/lib/share-link";

const PRESETS: SharePreset[] = ["1h", "1d", "7d", "30d"];
const PRESET_LABEL = { "1h": "sharePreset1h", "1d": "sharePreset1d", "7d": "sharePreset7d", "30d": "sharePreset30d" } as const;
const STATUS_LABEL = { active: "shareStatusActive", expired: "shareStatusExpired", revoked: "shareStatusRevoked" } as const;

export function ShareLinks({ taskId }: { taskId: string }) {
  const language = useLanguage();
  const t = useTranslator();
  const [open, setOpen] = useState(false);
  const [shares, setShares] = useState<ShareLinkMeta[]>([]);
  const [preset, setPreset] = useState<SharePreset | "custom">("1d");
  const [custom, setCustom] = useState("");
  const [includeComments, setIncludeComments] = useState(false);
  const [includeWorkflow, setIncludeWorkflow] = useState(false);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [pending, setPending] = useState(false);

  async function load() {
    const data = await api.request<{ shares: ShareLinkMeta[] }>(`/api/tasks/${encodeURIComponent(taskId)}/shares`);
    setShares(data.shares);
  }

  async function openDialog() {
    setIncludeComments(false);
    setIncludeWorkflow(false);
    setRevealed(null);
    setError(null);
    setOpen(true);
    try {
      await load();
    } catch (err: unknown) {
      setError(errorText(err));
    }
  }

  function closeDialog() {
    setOpen(false);
    setRevealed(null);
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const body: { preset?: SharePreset; expiresAt?: string; includeComments: boolean; includeWorkflow: boolean } = {
        includeComments, includeWorkflow,
      };
      if (preset === "custom") body.expiresAt = new Date(custom).toISOString();
      else body.preset = preset;
      const created = await api.request<{ share: ShareLinkMeta; token: string }>(`/api/tasks/${encodeURIComponent(taskId)}/shares`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setRevealed(sharePageUrl(created.token));
      setIncludeComments(false);
      setIncludeWorkflow(false);
      await load();
    } catch (err: unknown) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setPending(false);
    }
  }

  async function revoke(id: string) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await api.request(`/api/tasks/${encodeURIComponent(taskId)}/shares/${encodeURIComponent(id)}/revoke`, { method: "POST", body: "{}" });
      await load();
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => void openDialog()}>{t("shareOpen")}</Button>
      {open ? (
        <Dialog open={open} onOpenChange={(next) => { if (!next) closeDialog(); }} title={t("shareOpen")} description={t("shareRawWarning")}>
          <form className="share-form" onSubmit={(event) => void create(event)}>
            <p className="tiny">{t(shareAudience(window.location.hostname) === "loopback" ? "shareLoopbackReach" : "shareRemoteReach", window.location.origin)}</p>
            <fieldset>
              <legend>{t("shareExpiry")}</legend>
              {PRESETS.map((item) => (
                <label key={item}><input type="radio" name="share-expiry" checked={preset === item} onChange={() => setPreset(item)} /> {t(PRESET_LABEL[item])}</label>
              ))}
              <label><input type="radio" name="share-expiry" checked={preset === "custom"} onChange={() => setPreset("custom")} /> {t("sharePresetCustom")}</label>
              {preset === "custom" ? (
                <label>{t("shareCustomExpiry")} <input type="datetime-local" required value={custom} onChange={(event) => setCustom(event.target.value)} /></label>
              ) : null}
            </fieldset>
            <label><input type="checkbox" checked={includeComments} onChange={(event) => setIncludeComments(event.target.checked)} /> {t("shareIncludeComments")}</label>
            <label><input type="checkbox" checked={includeWorkflow} onChange={(event) => setIncludeWorkflow(event.target.checked)} /> {t("shareIncludeWorkflow")}</label>
            <div className="detail-actions">
              <Button type="submit" size="sm" disabled={pending}>{t("shareCreate")}</Button>
              <Button type="button" size="sm" variant="outline" onClick={closeDialog}>{t("cancel")}</Button>
            </div>
          </form>
          {revealed ? (
            <div>
              <p className="secret" data-share-secret>{revealed}</p>
              <p className="tiny">{t("shareShownOnce")}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void copyText(revealed)}>{t("shareCopy")}</Button>
            </div>
          ) : null}
          {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
          <section aria-label={t("shareLinksHeading")}>
            <h3>{t("shareLinksHeading")}</h3>
            {shares.length === 0 ? <p className="muted">{t("shareNoLinks")}</p> : (
              <ul className="share-links">
                {shares.map((share) => (
                  <li key={share.id} className="share-link-row">
                    <span className="break">{share.id}</span>
                    <span className="tiny">{t("shareCreated", formatWhen(share.createdAt, language))} · {t("shareExpires", formatWhen(share.expiresAt, language, "absolute"))}</span>
                    <span className="tiny">{[share.includeComments ? t("shareIncludeComments") : null, share.includeWorkflow ? t("shareIncludeWorkflow") : null, t(STATUS_LABEL[share.status])].filter(Boolean).join(" · ")}</span>
                    {share.status === "active" ? <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void revoke(share.id)}>{t("shareRevoke")}</Button> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </Dialog>
      ) : null}
    </>
  );
}
