import { useEffect, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify } from "@/components/ui/feedback";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

const MAX_DEFAULT_CHAT_CWD_LENGTH = 2_000;

export function HostDefaultChatCwdEditor({
  connection,
  busy,
  onRefresh,
}: {
  connection: ConnectionDto;
  busy: boolean;
  onRefresh: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const saved = connection.defaultChatCwd ?? "";
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const lastSyncedRef = useRef(saved);
  const ticketRef = useRef(0);
  const mountedRef = useRef(true);
  const dirty = draft !== saved;
  const canSave = draft.trim() !== saved.trim();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      ticketRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const previousSynced = lastSyncedRef.current;
    lastSyncedRef.current = saved;
    setDraft((current) => (current === previousSynced ? saved : current));
  }, [saved]);

  async function submitCwd(nextCwd: string, successKey: "hostDefaultChatCwdSaved" | "hostDefaultChatCwdCleared") {
    if (saving) return;
    const ticket = ticketRef.current + 1;
    ticketRef.current = ticket;
    setSaving(true);
    setError(null);
    try {
      const response = await api.request<{ connection: ConnectionDto }>(`/api/connections/${connection.id}`, {
        method: "PATCH",
        body: JSON.stringify({ defaultChatCwd: nextCwd }),
      });
      if (!mountedRef.current || ticket !== ticketRef.current) return;
      const persisted = response.connection.defaultChatCwd ?? "";
      lastSyncedRef.current = persisted;
      setDraft(persisted);
      notify(message(successKey));
      onRefresh();
    } catch (err) {
      if (!mountedRef.current || ticket !== ticketRef.current) return;
      setError(errorText(err));
    } finally {
      if (mountedRef.current && ticket === ticketRef.current) setSaving(false);
    }
  }

  function handleCancel() {
    lastSyncedRef.current = saved;
    setDraft(saved);
    setError(null);
  }

  return (
    <Disclosure
      className="host-default-chat-cwd"
      open={open}
      onOpenChange={setOpen}
      summary={t("hostDefaultChatCwd")}
      meta={saved.length > 0 ? <span className="mono" title={saved}>{saved}</span> : t("hostDefaultChatCwdUnset")}
    >
      {open ? (
        <>
          <Field label={t("hostDefaultChatCwd")} hint={t("hostDefaultChatCwdHint")}>
            <input
              type="text"
              className="mono"
              value={draft}
              maxLength={MAX_DEFAULT_CHAT_CWD_LENGTH}
              disabled={busy || saving}
              placeholder={t("hostDefaultChatCwdPlaceholder")}
              onChange={(event) => {
                setDraft(event.target.value);
                if (error) setError(null);
              }}
            />
          </Field>
          {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
          <div className="form-actions">
            <Button
              type="button"
              disabled={busy || saving || !canSave}
              onClick={() => {
                void submitCwd(draft, draft.trim() === "" ? "hostDefaultChatCwdCleared" : "hostDefaultChatCwdSaved");
              }}
            >
              {saving ? t("saving") : t("save")}
            </Button>
            {dirty ? (
              <Button type="button" variant="ghost" disabled={busy || saving} onClick={handleCancel}>
                {t("cancel")}
              </Button>
            ) : null}
            {saved.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                disabled={busy || saving}
                onClick={() => { void submitCwd("", "hostDefaultChatCwdCleared"); }}
              >
                {t("hostSystemPromptClear")}
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
    </Disclosure>
  );
}
