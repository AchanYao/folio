import { useEffect, useRef, useState, type FormEvent } from "react";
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

export type ShareLinksController = {
  open: boolean;
  shares: ShareLinkMeta[];
  preset: SharePreset | "custom";
  setPreset: (preset: SharePreset | "custom") => void;
  custom: string;
  setCustom: (value: string) => void;
  includeComments: boolean;
  setIncludeComments: (checked: boolean) => void;
  includeWorkflow: boolean;
  setIncludeWorkflow: (checked: boolean) => void;
  revealed: string | null;
  error: DisplayText | null;
  pending: boolean;
  openDialog: () => Promise<void>;
  closeDialog: () => void;
  create: (event: FormEvent) => Promise<void>;
  revoke: (id: string) => Promise<void>;
};

export function useShareLinks(taskId: string, ready = true): ShareLinksController {
  const [open, setOpen] = useState(false);
  const [shares, setShares] = useState<ShareLinkMeta[]>([]);
  const [preset, setPreset] = useState<SharePreset | "custom">("1d");
  const [custom, setCustom] = useState("");
  const [includeComments, setIncludeComments] = useState(false);
  const [includeWorkflow, setIncludeWorkflow] = useState(false);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [pending, setPending] = useState(false);
  const taskIdRef = useRef(taskId);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const epochRef = useRef(0);

  useEffect(() => {
    taskIdRef.current = taskId;
    epochRef.current += 1;
    setOpen(false);
    setShares([]);
    setPreset("1d");
    setCustom("");
    setIncludeComments(false);
    setIncludeWorkflow(false);
    setRevealed(null);
    setError(null);
    setPending(false);
  }, [taskId]);

  useEffect(() => {
    if (ready) return;
    epochRef.current += 1;
    setOpen(false);
    setShares([]);
    setRevealed(null);
    setError(null);
    setPending(false);
  }, [ready]);

  async function load(expectedTaskId: string, expectedEpoch: number) {
    const data = await api.request<{ shares: ShareLinkMeta[] }>(`/api/tasks/${encodeURIComponent(expectedTaskId)}/shares`);
    if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
      setShares(data.shares);
    }
  }

  async function openDialog() {
    if (!readyRef.current) return;
    const expectedTaskId = taskId;
    const expectedEpoch = epochRef.current;
    setIncludeComments(false);
    setIncludeWorkflow(false);
    setRevealed(null);
    setError(null);
    setOpen(true);
    try {
      await load(expectedTaskId, expectedEpoch);
    } catch (err: unknown) {
      if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
        setError(errorText(err));
      }
    }
  }

  function closeDialog() {
    setOpen(false);
    setRevealed(null);
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (pending || !readyRef.current) return;
    const expectedTaskId = taskId;
    const expectedEpoch = epochRef.current;
    setPending(true);
    setError(null);
    try {
      const body: { preset?: SharePreset; expiresAt?: string; includeComments: boolean; includeWorkflow: boolean } = {
        includeComments, includeWorkflow,
      };
      if (preset === "custom") body.expiresAt = new Date(custom).toISOString();
      else body.preset = preset;
      const created = await api.request<{ share: ShareLinkMeta; token: string }>(`/api/tasks/${encodeURIComponent(expectedTaskId)}/shares`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!readyRef.current || taskIdRef.current !== expectedTaskId || epochRef.current !== expectedEpoch) return;
      setRevealed(sharePageUrl(created.token));
      setIncludeComments(false);
      setIncludeWorkflow(false);
      await load(expectedTaskId, expectedEpoch);
    } catch (err: unknown) {
      if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
        setError(err instanceof ApiError ? err.displayText : errorText(err));
      }
    } finally {
      if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
        setPending(false);
      }
    }
  }

  async function revoke(id: string) {
    if (pending || !readyRef.current) return;
    const expectedTaskId = taskId;
    const expectedEpoch = epochRef.current;
    setPending(true);
    setError(null);
    try {
      await api.request(`/api/tasks/${encodeURIComponent(expectedTaskId)}/shares/${encodeURIComponent(id)}/revoke`, { method: "POST", body: "{}" });
      if (!readyRef.current || taskIdRef.current !== expectedTaskId || epochRef.current !== expectedEpoch) return;
      await load(expectedTaskId, expectedEpoch);
    } catch (err: unknown) {
      if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
        setError(errorText(err));
      }
    } finally {
      if (readyRef.current && taskIdRef.current === expectedTaskId && epochRef.current === expectedEpoch) {
        setPending(false);
      }
    }
  }

  return {
    open: open && ready, shares, preset, setPreset, custom, setCustom, includeComments, setIncludeComments,
    includeWorkflow, setIncludeWorkflow, revealed, error, pending, openDialog, closeDialog, create, revoke,
  };
}

export function ShareLinksTrigger({ onOpen, disabled = false }: { onOpen: () => void | Promise<void>; disabled?: boolean }) {
  const t = useTranslator();
  return <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => void onOpen()}>{t("shareOpen")}</Button>;
}

export function ShareLinksDialog({ share }: { share: ShareLinksController }) {
  const language = useLanguage();
  const t = useTranslator();
  if (!share.open) return null;
  return (
    <Dialog open={share.open} onOpenChange={(next) => { if (!next) share.closeDialog(); }} title={t("shareOpen")} description={t("shareRawWarning")}>
      <form className="share-form" onSubmit={(event) => void share.create(event)}>
        <p className="tiny">{t(shareAudience(window.location.hostname) === "loopback" ? "shareLoopbackReach" : "shareRemoteReach", window.location.origin)}</p>
        <fieldset>
          <legend>{t("shareExpiry")}</legend>
          {PRESETS.map((item) => (
            <label key={item}><input type="radio" name="share-expiry" checked={share.preset === item} onChange={() => share.setPreset(item)} /> {t(PRESET_LABEL[item])}</label>
          ))}
          <label><input type="radio" name="share-expiry" checked={share.preset === "custom"} onChange={() => share.setPreset("custom")} /> {t("sharePresetCustom")}</label>
          {share.preset === "custom" ? (
            <label>{t("shareCustomExpiry")} <input type="datetime-local" required value={share.custom} onChange={(event) => share.setCustom(event.target.value)} /></label>
          ) : null}
        </fieldset>
        <label><input type="checkbox" checked={share.includeComments} onChange={(event) => share.setIncludeComments(event.target.checked)} /> {t("shareIncludeComments")}</label>
        <label><input type="checkbox" checked={share.includeWorkflow} onChange={(event) => share.setIncludeWorkflow(event.target.checked)} /> {t("shareIncludeWorkflow")}</label>
        <div className="detail-actions">
          <Button type="submit" size="sm" disabled={share.pending}>{t("shareCreate")}</Button>
          <Button type="button" size="sm" variant="outline" onClick={share.closeDialog}>{t("cancel")}</Button>
        </div>
      </form>
      {share.revealed ? (
        <div>
          <p className="secret" data-share-secret>{share.revealed}</p>
          <p className="tiny">{t("shareShownOnce")}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void copyText(share.revealed!)}>{t("shareCopy")}</Button>
        </div>
      ) : null}
      {share.error ? <p className="note bad" role="alert">{display(share.error, language)}</p> : null}
      <section aria-label={t("shareLinksHeading")}>
        <h3>{t("shareLinksHeading")}</h3>
        {share.shares.length === 0 ? <p className="muted">{t("shareNoLinks")}</p> : (
          <ul className="share-links">
            {share.shares.map((item) => (
              <li key={item.id} className="share-link-row">
                <span className="break">{item.id}</span>
                <span className="tiny">{t("shareCreated", formatWhen(item.createdAt, language))} · {t("shareExpires", formatWhen(item.expiresAt, language, "absolute"))}</span>
                <span className="tiny">{[item.includeComments ? t("shareIncludeComments") : null, item.includeWorkflow ? t("shareIncludeWorkflow") : null, t(STATUS_LABEL[item.status])].filter(Boolean).join(" · ")}</span>
                {item.status === "active" ? <Button type="button" size="sm" variant="outline" disabled={share.pending} onClick={() => void share.revoke(item.id)}>{t("shareRevoke")}</Button> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Dialog>
  );
}

export function ShareLinks({ taskId }: { taskId: string }) {
  const share = useShareLinks(taskId);
  return (
    <>
      <ShareLinksTrigger onOpen={share.openDialog} />
      <ShareLinksDialog share={share} />
    </>
  );
}
