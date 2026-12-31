import { useEffect, useState } from "react";
import type { ModelCatalogProvider } from "@shared/dto/connection";
import type { WorkspaceArchiveWarningDto } from "@shared/dto/workspace-controls";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";
import { archiveWorkspaceApi, createFreeAgentApi, renameWorkspaceApi } from "./api";
import { loadComposerPreference } from "./composer-prefs";

export function RenameWorkspaceDialog({
  open,
  connectionId,
  workspaceId,
  initialTitle,
  onOpenChange,
  onRenamed,
}: {
  open: boolean;
  connectionId: string;
  workspaceId: string;
  initialTitle: string;
  onOpenChange: (open: boolean) => void;
  onRenamed: (title: string | null) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [title, setTitle] = useState(initialTitle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);

  useEffect(() => {
    if (open) {
      setTitle(initialTitle);
      setError(null);
    }
  }, [open, initialTitle]);

  async function save() {
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const res = await renameWorkspaceApi(connectionId, workspaceId, trimmed);
      onRenamed(res.title);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }} title={t("wsRenameTitle")}>
      <div className="stack">
        <input
          type="text"
          value={title}
          placeholder={t("wsRenamePlaceholder")}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void save(); } }}
        />
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="ws-dialog-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button type="button" disabled={busy || !title.trim()} onClick={() => void save()}>{t("save")}</Button>
        </div>
      </div>
    </Dialog>
  );
}

export function ArchiveWorkspaceDialog({
  open,
  connectionId,
  workspaceId,
  onOpenChange,
  onArchived,
}: {
  open: boolean;
  connectionId: string;
  workspaceId: string;
  onOpenChange: (open: boolean) => void;
  onArchived: (status: "archived" | "unknown") => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [warnings, setWarnings] = useState<WorkspaceArchiveWarningDto[]>([]);

  useEffect(() => {
    if (open) {
      setError(null);
      setWarnings([]);
    }
  }, [open]);

  async function confirmArchive() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setWarnings([]);
    try {
      const res = await archiveWorkspaceApi(connectionId, workspaceId);
      if ("ok" in res && res.ok) {
        onArchived("archived");
        onOpenChange(false);
      } else {
        onArchived("unknown");
        onOpenChange(false);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        const rawWarnings = err.details?.warnings;
        if (Array.isArray(rawWarnings)) {
          setWarnings(
            rawWarnings
              .filter((w): w is WorkspaceArchiveWarningDto => Boolean(w && typeof w === "object" && typeof (w as { message?: unknown }).message === "string"))
              .map((w) => ({ message: w.message, ...(w.code ? { code: w.code } : {}) })),
          );
        }
        setError(err.displayText);
      } else {
        setError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!busy) onOpenChange(next); }}
      title={t("wsArchiveConfirmTitle")}
      description={t("wsArchiveConfirmBody")}
    >
      <div className="stack">
        {warnings.length > 0 ? (
          <div className="ws-archive-warnings" role="alert">
            <strong>{t("wsArchiveBlockedTitle")}</strong>
            <ul>
              {warnings.map((w, i) => <li key={w.code ?? i}>{w.message}</li>)}
            </ul>
          </div>
        ) : null}
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="ws-dialog-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button type="button" variant="danger" disabled={busy} onClick={() => void confirmArchive()}>
            {t("wsArchiveAction")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function NewWorkspaceAgentDialog({
  open,
  connectionId,
  workspaceId,
  providers,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  connectionId: string;
  workspaceId: string;
  providers: ModelCatalogProvider[];
  onOpenChange: (open: boolean) => void;
  onCreated: (agentId: string | null, unknown: boolean) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const pref = loadComposerPreference(connectionId);
  const [provider, setProvider] = useState(pref?.provider || providers[0]?.id || "");
  const [model, setModel] = useState(pref?.modelId || "");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [requestId, setRequestId] = useState(() => createClientMessageId());

  useEffect(() => {
    if (!open) return;
    const nextPref = loadComposerPreference(connectionId);
    const chosenProvider = nextPref?.provider && providers.some((p) => p.id === nextPref.provider)
      ? nextPref.provider
      : providers[0]?.id ?? "";
    const providerObj = providers.find((p) => p.id === chosenProvider);
    const chosenModel = nextPref?.modelId && providerObj?.models.some((m) => m.id === nextPref.modelId)
      ? nextPref.modelId
      : providerObj?.models.find((m) => m.isDefault)?.id ?? providerObj?.models[0]?.id ?? "";
    setProvider(chosenProvider);
    setModel(chosenModel);
    setTitle("");
    setPrompt("");
    setError(null);
    setRequestId(createClientMessageId());
  }, [open, connectionId, providers]);

  const activeProvider = providers.find((p) => p.id === provider) ?? providers[0] ?? null;

  async function submit() {
    if (busy || !provider) return;
    setBusy(true);
    setError(null);
    try {
      const res = await createFreeAgentApi(connectionId, workspaceId, {
        clientRequestId: requestId,
        provider,
        ...(model ? { model } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(prompt.trim() ? { initialPrompt: prompt.trim() } : {}),
      });
      if (res.status === "created") {
        onCreated(res.agent.id, false);
        onOpenChange(false);
      } else {
        onCreated(null, true);
        onOpenChange(false);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }} title={t("wsNewAgentTitle")}>
      <div className="stack">
        <div className="ws-pop-grid-2">
          <label className="ws-pop-field">
            <span className="meta">{t("ctrlProviderLabel")}</span>
            <Select
              size="sm"
              value={provider}
              onChange={(e) => {
                const nextP = e.target.value;
                setProvider(nextP);
                const found = providers.find((p) => p.id === nextP);
                setModel(found?.models.find((m) => m.isDefault)?.id ?? found?.models[0]?.id ?? "");
              }}
            >
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          </label>
          <label className="ws-pop-field">
            <span className="meta">{t("ctrlModelLabel")}</span>
            <Select size="sm" value={model} onChange={(e) => setModel(e.target.value)}>
              {(activeProvider?.models ?? []).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </Select>
          </label>
        </div>
        <label className="ws-pop-field">
          <span className="meta">{t("wsNewAgentTitleField")}</span>
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="ws-pop-field">
          <span className="meta">{t("wsNewAgentPromptField")}</span>
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="ws-dialog-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          <Button type="button" disabled={busy || !provider} onClick={() => void submit()}>{t("wsNewAgentCreate")}</Button>
        </div>
      </div>
    </Dialog>
  );
}
