import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import { TerminalMobileAuxBar } from "./mobile-aux-bar";
import { useWorkspaceTerminal, type TerminalStreamCallbacks } from "./use-workspace-terminal";
import { XtermViewport, type XtermViewportHandle } from "./xterm-viewport";
import "./workspace-terminal.css";

export default function WorkspaceTerminalPane({
  taskId,
  stageRunId,
  workspaceUrl,
  refreshTick,
}: {
  taskId: string;
  stageRunId: string;
  workspaceUrl?: string | null;
  refreshTick: number;
}) {
  const t = useTranslator();
  const language = useLanguage();

  const viewportRef = useRef<XtermViewportHandle | null>(null);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const ctrlArmedRef = useRef(false);
  useEffect(() => {
    ctrlArmedRef.current = ctrlArmed;
  }, [ctrlArmed]);

  const callbacksRef = useRef<TerminalStreamCallbacks>({
    onReplayBegin: () => {
      viewportRef.current?.reset();
    },
    onReplayEnd: () => {
      viewportRef.current?.fitAndClaim();
    },
    onData: (chunk) => {
      viewportRef.current?.write(chunk);
    },
  });

  const getViewportSize = useCallback(() => viewportRef.current?.getSize(), []);

  const term = useWorkspaceTerminal({
    taskId,
    stageRunId,
    refreshTick,
    getViewportSize,
    callbacksRef,
  });

  useEffect(() => {
    setCtrlArmed(false);
  }, [term.selectedId]);

  const handleAuxKey = useCallback((seq: string) => {
    setCtrlArmed(false);
    term.sendInput(seq);
    viewportRef.current?.focus();
  }, [term]);

  const atLimit = term.terminals.length >= term.maxTerminals;

  if (term.loading && term.terminals.length === 0 && !term.listError && term.supported) {
    return (
      <div className="ws-term-shell">
        <div className="ws-tools-center-guard">
          <Loader2 size={18} aria-hidden="true" className="ws-tools-spin" />
          <p className="ws-tools-guard-title">{t("wsTerminalLoading")}</p>
        </div>
      </div>
    );
  }

  if (!term.supported) {
    return (
      <div className="ws-term-shell">
        <div className="ws-tools-center-guard">
          <TerminalIcon size={22} aria-hidden="true" className="ws-tools-guard-icon" />
          <p className="ws-tools-guard-title">{t("wsTerminalUnsupportedTitle")}</p>
          <p className="tiny ws-term-guard-desc">{t("wsTerminalUnsupportedHint")}</p>
          {workspaceUrl ? (
            <Button variant="outline" size="sm" asChild>
              <a
                className="ws-term-ext-link"
                href={workspaceUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>{t("wsTerminalOpenNativeLink")}</span>
              </a>
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (term.listError && term.terminals.length === 0) {
    return (
      <div className="ws-term-shell">
        <div className="ws-tools-center-guard">
          <AlertTriangle size={22} aria-hidden="true" className="ws-tools-guard-icon" />
          <p className="ws-tools-guard-title">{display(term.listError, language)}</p>
          <div className="ws-term-guard-actions">
            <Button type="button" size="sm" variant="outline" onClick={() => void term.loadList()}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t("wsToolsRetry")}</span>
            </Button>
            {workspaceUrl ? (
              <Button variant="outline" size="sm" asChild>
                <a
                  className="ws-term-ext-link"
                  href={workspaceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>{t("wsTerminalOpenNativeLink")}</span>
                </a>
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  const activeTerminal = term.terminals.find((item) => item.id === term.selectedId) ?? null;

  return (
    <div className="ws-term-shell">
      <div className="ws-term-tabbar">
        <div className="ws-term-tabs" role="tablist" aria-label={t("wsToolsTabTerminal")}>
          {term.terminals.map((item, idx) => {
            const selected = item.id === term.selectedId;
            const label = item.title || item.name || t("wsTerminalDefaultTab", idx + 1);
            return (
              <div key={item.id} className="ws-term-tab" data-selected={selected ? "true" : undefined}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="ws-term-tab-trigger"
                  onClick={() => term.selectTerminal(item.id)}
                >
                  <span
                    className="ws-term-status-dot"
                    data-state={selected ? term.connectionStatus : "idle"}
                    aria-hidden="true"
                  />
                  <span className="ws-term-tab-label">{label}</span>
                  {item.origin === "external" ? (
                    <span className="ws-term-origin-tag">{t("wsTerminalExternalTag")}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="ws-term-tab-close"
                  aria-label={t("wsTerminalCloseTab", label)}
                  title={t("wsTerminalCloseTab", label)}
                  disabled={term.killingId === item.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    term.requestCloseTerminal(item);
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="ws-term-tabbar-actions">
          <span className="ws-term-count" title={t("wsTerminalLimitTitle", term.maxTerminals)}>
            {term.terminals.length}/{term.maxTerminals}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ws-term-new-btn"
            disabled={term.creating || atLimit}
            title={atLimit ? t("wsTerminalLimitReached", term.maxTerminals) : t("wsTerminalNew")}
            aria-label={t("wsTerminalNew")}
            onClick={() => void term.createTerminal()}
          >
            {term.creating ? <Loader2 size={13} aria-hidden="true" className="ws-tools-spin" /> : <Plus size={13} aria-hidden="true" />}
            <span className="ws-term-new-label">{t("wsTerminalNew")}</span>
          </Button>
        </div>
      </div>

      {term.pendingExternalKill ? (
        <div className="ws-tools-inline-banner ws-tools-banner-warning" role="alert">
          <div className="ws-tools-banner-copy">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>
              {t(
                "wsTerminalExternalKillConfirm",
                term.pendingExternalKill.title || term.pendingExternalKill.name,
              )}
            </span>
          </div>
          <div className="ws-tools-banner-actions">
            <Button type="button" size="sm" variant="outline" onClick={term.cancelExternalKill}>
              {t("wsTerminalExternalKillCancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              disabled={term.killingId === term.pendingExternalKill.id}
              onClick={term.confirmExternalKill}
            >
              {t("wsTerminalExternalKillProceed")}
            </Button>
          </div>
        </div>
      ) : null}

      {term.actionError ? (
        <div className="ws-tools-inline-banner ws-tools-banner-danger" role="alert">
          <div className="ws-tools-banner-copy">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{display(term.actionError, language)}</span>
          </div>
        </div>
      ) : null}

      {term.notice ? (
        <div
          className={`ws-tools-inline-banner ${
            term.notice.tone === "danger"
              ? "ws-tools-banner-danger"
              : term.notice.tone === "warning"
                ? "ws-tools-banner-warning"
                : "ws-tools-banner-neutral"
          }`}
          role={term.notice.tone === "danger" ? "alert" : "status"}
        >
          <div className="ws-tools-banner-copy">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{display(term.notice.text, language)}</span>
          </div>
          {term.notice.canReconnect ? (
            <div className="ws-tools-banner-actions">
              <Button type="button" size="sm" variant="outline" onClick={term.reconnect}>
                <RefreshCw size={13} aria-hidden="true" />
                <span>{t("wsTerminalReconnect")}</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTerminal ? (
        <>
          <div className="ws-term-stage">
            <XtermViewport
              ref={viewportRef}
              terminalKey={`${taskId}:${stageRunId}:${activeTerminal.id}`}
              ctrlArmedRef={ctrlArmedRef}
              onConsumeCtrl={() => setCtrlArmed(false)}
              onInput={term.sendInput}
              onResize={term.sendResize}
            />
          </div>
          <TerminalMobileAuxBar
            ctrlArmed={ctrlArmed}
            disabled={term.connectionStatus !== "connected"}
            onToggleCtrl={() => {
              setCtrlArmed((prev) => !prev);
              viewportRef.current?.focus();
            }}
            onSendKey={handleAuxKey}
          />
        </>
      ) : (
        <div className="ws-tools-center-guard">
          <TerminalIcon size={22} aria-hidden="true" className="ws-tools-guard-icon" />
          <p className="ws-tools-guard-title">{t("wsTerminalEmptyTitle")}</p>
          <p className="tiny ws-term-guard-desc">{t("wsTerminalEmptyHint")}</p>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={term.creating}
            onClick={() => void term.createTerminal()}
          >
            {term.creating ? <Loader2 size={13} aria-hidden="true" className="ws-tools-spin" /> : <Plus size={13} aria-hidden="true" />}
            <span>{t("wsTerminalNew")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
