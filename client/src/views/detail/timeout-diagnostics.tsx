import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  StageTimeoutDiagnosticResponseDto,
  StageTimeoutDiagnosticUnavailableReason,
} from "@shared/stage-timeout";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";

type DiagState =
  | { kind: "loading"; previous: StageTimeoutDiagnosticResponseDto | null }
  | { kind: "ready"; data: StageTimeoutDiagnosticResponseDto }
  | { kind: "error"; previous: StageTimeoutDiagnosticResponseDto | null };

const UNAVAILABLE_COPY: Record<StageTimeoutDiagnosticUnavailableReason, MessageKey> = {
  demo_mode: "stageTimeoutDiagDemo",
  connection_offline: "stageTimeoutDiagOffline",
  unsupported: "stageTimeoutDiagUnsupported",
  unavailable: "stageTimeoutDiagUnavailable",
};

function statusTone(raw: string): BadgeTone {
  const value = raw.trim().toLowerCase();
  if (value === "running" || value === "in_progress" || value === "active") return "primary";
  if (value === "error" || value === "failed" || value === "blocked" || value === "canceled" || value === "cancelled") {
    return "danger";
  }
  if (value === "completed" || value === "done" || value === "succeeded" || value === "delivered") {
    return "success";
  }
  if (value === "waiting" || value === "pending" || value === "awaiting_permission") return "warning";
  return "neutral";
}

function isDiagnosticResponse(value: unknown): value is StageTimeoutDiagnosticResponseDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.available === true) {
    if (record.reason !== null || !record.diagnostic || typeof record.diagnostic !== "object" || Array.isArray(record.diagnostic)) {
      return false;
    }
    const diag = record.diagnostic as Record<string, unknown>;
    return Array.isArray(diag.toolCalls) && Array.isArray(diag.assistantSnippets);
  }
  if (record.available === false) {
    return record.diagnostic === null && typeof record.reason === "string" && Object.hasOwn(UNAVAILABLE_COPY, record.reason);
  }
  return false;
}

export function TimeoutDiagnostics({
  taskId,
  stageId,
  runId,
  escalatedAt,
}: {
  taskId: string;
  stageId: string;
  runId: string;
  escalatedAt: string;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const fetchKey = `${taskId}:${stageId}:${runId}:${escalatedAt}`;
  const controllerRef = useRef<AbortController | null>(null);
  const [state, setState] = useState<DiagState>({ kind: "loading", previous: null });

  const load = useCallback(
    (preservePrevious: boolean) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setState((prev) => {
        const previous = preservePrevious
          ? (prev.kind === "ready" ? prev.data : prev.previous)
          : null;
        return { kind: "loading", previous };
      });
      const url = `/api/tasks/${encodeURIComponent(taskId)}/stages/${encodeURIComponent(stageId)}/timeout/diagnostics?runId=${encodeURIComponent(runId)}`;
      api.request<unknown>(url, { signal: controller.signal }).then((payload) => {
        if (controller.signal.aborted) return;
        if (!isDiagnosticResponse(payload)) {
          setState((prev) => ({ kind: "error", previous: prev.kind === "ready" ? prev.data : prev.previous }));
          return;
        }
        setState({ kind: "ready", data: payload });
      }).catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev) => ({ kind: "error", previous: prev.kind === "ready" ? prev.data : prev.previous }));
      });
    },
    [taskId, stageId, runId],
  );

  useEffect(() => {
    load(false);
    return () => {
      controllerRef.current?.abort();
    };
  }, [fetchKey, load]);

  const loading = state.kind === "loading";
  const current = state.kind === "ready" ? state.data : state.previous;
  const diagnostic = current?.available ? current.diagnostic : null;
  const latestTool = diagnostic?.toolCalls.at(-1) ?? null;
  const latestSnippet = diagnostic?.assistantSnippets.at(-1) ?? null;
  const unavailableReason = current && !current.available ? current.reason : null;

  const metaText = diagnostic
    ? t("stageTimeoutDiagMetaCount", diagnostic.toolCalls.length)
    : null;

  return (
    <div className="timeout-diag">
      {loading && !current ? (
        <p className="tiny timeout-diag-meta" role="status">{t("stageTimeoutDiagLoading")}</p>
      ) : null}

      {state.kind === "error" && !diagnostic ? (
        <p className="tiny timeout-diag-meta timeout-diag-unavailable" role="status">
          <span>{t("stageTimeoutDiagRequestError")}</span>
          <button type="button" className="linkish timeout-diag-retry" onClick={() => load(false)}>
            {t("stageTimeoutDiagRetry")}
          </button>
        </p>
      ) : null}

      {!loading && state.kind !== "error" && unavailableReason ? (
        <p className="tiny timeout-diag-meta timeout-diag-unavailable" role="status">
          <span>{t(UNAVAILABLE_COPY[unavailableReason])}</span>
          <button type="button" className="linkish timeout-diag-retry" onClick={() => load(false)}>
            {t("stageTimeoutDiagRetry")}
          </button>
        </p>
      ) : null}

      {diagnostic ? (
        <div className="timeout-diag-summary">
          {!latestTool && !latestSnippet ? (
            <div className="timeout-diag-line">
              <Badge tone={statusTone(diagnostic.agentStatus)}>{diagnostic.agentStatus}</Badge>
              <span className="tiny timeout-diag-meta">
                {t("stageTimeoutDiagEmpty")}
                {diagnostic.agentUpdatedAt ? (
                  <>
                    {" · "}
                    <span className="tabular-nums">
                      {t("stageTimeoutDiagLastActivity", formatWhen(diagnostic.agentUpdatedAt, language, "absolute"))}
                    </span>
                  </>
                ) : null}
              </span>
            </div>
          ) : (
            <>
              {latestTool ? (
                <div className="timeout-diag-line">
                  <Badge tone={statusTone(latestTool.status)}>{latestTool.status}</Badge>
                  <code className="timeout-diag-code">{latestTool.kind} · {latestTool.name}</code>
                  {latestTool.summary ? (
                    <span className="tiny timeout-diag-text">{latestTool.summary}</span>
                  ) : null}
                </div>
              ) : null}
              {latestSnippet ? (
                <p className="tiny timeout-diag-snippet">{latestSnippet.text}</p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      <Disclosure
        className="timeout-diag-disclosure"
        summary={t("stageTimeoutDiagDisclosure")}
        meta={metaText ? <span className="tabular-nums">{metaText}</span> : undefined}
      >
        <div className="timeout-diag-body">
          <div className="timeout-diag-head">
            <div className="timeout-diag-meta-row tiny tabular-nums">
              {diagnostic ? (
                <>
                  <span><Badge tone={statusTone(diagnostic.agentStatus)}>{diagnostic.agentStatus}</Badge></span>
                  <span>{t("stageTimeoutDiagCapturedAt", formatWhen(diagnostic.capturedAt, language, "absolute"))}</span>
                  {diagnostic.activeTurnStartedAt ? (
                    <span>{t("stageTimeoutDiagTurnStarted", formatWhen(diagnostic.activeTurnStartedAt, language, "absolute"))}</span>
                  ) : null}
                  {diagnostic.agentUpdatedAt ? (
                    <span>{t("stageTimeoutDiagLastActivity", formatWhen(diagnostic.agentUpdatedAt, language, "absolute"))}</span>
                  ) : null}
                  {diagnostic.pendingPermissionCount > 0 ? (
                    <span>{t("stageTimeoutDiagPendingPerms", diagnostic.pendingPermissionCount)}</span>
                  ) : null}
                </>
              ) : (
                <span>
                  {state.kind === "error"
                    ? t("stageTimeoutDiagRequestError")
                    : unavailableReason
                      ? t(UNAVAILABLE_COPY[unavailableReason])
                      : t("stageTimeoutDiagLoading")}
                </span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="timeout-diag-refresh"
              disabled={loading}
              aria-busy={loading || undefined}
              onClick={() => load(true)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {loading ? t("stageTimeoutDiagRefreshing") : t("stageTimeoutDiagRefresh")}
            </Button>
          </div>

          {diagnostic ? (
            <>
              <div className="timeout-diag-group">
                <strong className="timeout-diag-heading">{t("stageTimeoutDiagToolsHeading")}</strong>
                {diagnostic.toolCalls.length === 0 ? (
                  <p className="tiny timeout-diag-meta">{t("stageTimeoutDiagNoTools")}</p>
                ) : (
                  <ul className="timeout-diag-list">
                    {diagnostic.toolCalls.map((call, idx) => (
                      <li key={`${call.startedAt ?? "t"}-${call.name}-${idx}`} className="timeout-diag-item">
                        <div className="timeout-diag-line">
                          <Badge tone={statusTone(call.status)}>{call.status}</Badge>
                          <code className="timeout-diag-code">{call.kind} · {call.name}</code>
                          {call.startedAt ? (
                            <span className="tiny timeout-diag-meta tabular-nums">
                              {formatWhen(call.startedAt, language, "absolute")}
                            </span>
                          ) : null}
                        </div>
                        {call.summary ? <p className="tiny timeout-diag-text">{call.summary}</p> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="timeout-diag-group">
                <strong className="timeout-diag-heading">{t("stageTimeoutDiagSnippetsHeading")}</strong>
                {diagnostic.assistantSnippets.length === 0 ? (
                  <p className="tiny timeout-diag-meta">{t("stageTimeoutDiagNoSnippets")}</p>
                ) : (
                  <ul className="timeout-diag-list">
                    {diagnostic.assistantSnippets.map((snippet, idx) => (
                      <li key={`${snippet.at ?? "s"}-${idx}`} className="timeout-diag-item">
                        <p className="tiny timeout-diag-snippet">{snippet.text}</p>
                        {snippet.at ? (
                          <span className="tiny timeout-diag-meta tabular-nums">
                            {formatWhen(snippet.at, language, "absolute")}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : null}
        </div>
      </Disclosure>
    </div>
  );
}
