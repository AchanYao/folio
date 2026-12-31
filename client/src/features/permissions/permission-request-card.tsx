import { useState } from "react";
import {
  Bot,
  ExternalLink,
  Eye,
  FilePenLine,
  FilePlus2,
  Globe,
  Lock,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  HumanPermissionContextDto,
  HumanPermissionRequestDto,
  PermissionChallengeResponseDto,
  PermissionChoiceId,
  PermissionContextBlockReason,
  PermissionRequestAllowBlockReason,
  PermissionRespondResultDto,
} from "@shared/permission-proxy";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { HoldConfirmButton } from "./hold-confirm-button";

function ToolIcon({ request }: { request: HumanPermissionRequestDto }) {
  const type = request.detail?.type;
  if (type === "shell") return <Terminal size={14} aria-hidden="true" />;
  if (type === "read") return <Eye size={14} aria-hidden="true" />;
  if (type === "edit") return <FilePenLine size={14} aria-hidden="true" />;
  if (type === "write") return <FilePlus2 size={14} aria-hidden="true" />;
  if (type === "search") return <Search size={14} aria-hidden="true" />;
  if (type === "fetch") return <Globe size={14} aria-hidden="true" />;
  if (type === "sub_agent") return <Bot size={14} aria-hidden="true" />;
  return <Wrench size={14} aria-hidden="true" />;
}

function toolSubtitleKey(request: HumanPermissionRequestDto): MessageKey {
  if (request.kind === "plan") return "permSubtitlePlan";
  if (request.kind === "question") return "permSubtitleQuestion";
  if (request.kind === "mode") return "permSubtitleMode";
  if (request.mcp) return "permSubtitleMcp";
  switch (request.detail?.type) {
    case "shell": return "permSubtitleShell";
    case "read": return "permSubtitleRead";
    case "edit": return "permSubtitleEdit";
    case "write": return "permSubtitleWrite";
    case "search": return "permSubtitleSearch";
    case "fetch": return "permSubtitleFetch";
    case "sub_agent": return "permSubtitleSubAgent";
    case "worktree_setup": return "permSubtitleWorktree";
    default: return "permSubtitleTool";
  }
}

function contextBlockMessage(reason: PermissionContextBlockReason, hostName: string | null, t: Translator): string {
  switch (reason) {
    case "demo_mode": return t("permBlockDemoMode");
    case "passphrase_required": return t("permBlockPassphraseRequired");
    case "unsupported_driver": return t("permBlockUnsupportedDriver");
    case "host_disabled": return hostName ? t("permBlockHostDisabled", hostName) : t("permBlockHostDisabledUnnamed");
    case "host_offline": return t("permBlockHostOffline");
    case "snapshot_stale": return t("permBlockSnapshotStale");
  }
}

function allowBlockMessage(reason: PermissionRequestAllowBlockReason, t: Translator): string {
  switch (reason) {
    case "provider_unsupported": return t("permAllowBlockProviderUnsupported");
    case "allow_requires_paseo": return t("permAllowBlockRequiresPaseo");
    case "answer_requires_paseo": return t("permAllowBlockAnswerRequiresPaseo");
    case "detail_truncated": return t("permAllowBlockTruncated");
    case "detail_redacted": return t("permAllowBlockRedacted");
  }
}

function primaryPreview(request: HumanPermissionRequestDto): {
  code: string | null;
  diffCounts?: { added: number; removed: number };
  fullBody: string | null;
  cwd?: string;
  disclosureTitleKey: MessageKey;
  disclosureMeta: (t: Translator) => string;
} {
  const d = request.detail;
  if (d?.type === "shell") {
    const lines = d.command.split(/\r?\n/);
    const firstLine = lines[0] ?? d.command;
    const hasMore = lines.length > 1 || Boolean(d.cwd) || d.command.length > 96;
    return {
      code: firstLine,
      fullBody: hasMore ? d.command : null,
      cwd: d.cwd,
      disclosureTitleKey: "permDisclosureCommand",
      disclosureMeta: (t) => request.truncated ? t("permMetaTruncated") : t("permMetaLinesRedacted", lines.length),
    };
  }
  if (d?.type === "edit") {
    const counts = d.addedLines !== undefined || d.removedLines !== undefined
      ? { added: d.addedLines ?? 0, removed: d.removedLines ?? 0 }
      : undefined;
    return {
      code: d.filePath,
      diffCounts: counts,
      fullBody: d.unifiedDiff ?? null,
      disclosureTitleKey: "permDisclosureDiff",
      disclosureMeta: (t) => request.truncated
        ? t("permMetaTruncated")
        : counts
          ? t("permMetaDiffRedacted", counts.added, counts.removed)
          : t("permMetaRedacted"),
    };
  }
  if (d?.type === "write") {
    return {
      code: d.filePath,
      fullBody: d.contentPreview ?? null,
      disclosureTitleKey: "permDisclosureWrite",
      disclosureMeta: (t) => request.truncated
        ? t("permMetaTruncated")
        : d.lineCount
          ? t("permMetaLinesRedacted", d.lineCount)
          : t("permMetaRedacted"),
    };
  }
  if (d?.type === "read") {
    const range = d.offset !== undefined && d.limit !== undefined
      ? ` (L${d.offset}–L${d.offset + d.limit})`
      : d.limit !== undefined
        ? ` (L1–L${d.limit})`
        : "";
    return {
      code: `${d.filePath}${range}`,
      fullBody: null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => t("permMetaRedacted"),
    };
  }
  if (d?.type === "search") {
    return {
      code: d.query,
      fullBody: null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => t("permMetaRedacted"),
    };
  }
  if (d?.type === "fetch") {
    return {
      code: d.url,
      fullBody: d.prompt ?? null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => t("permMetaRedacted"),
    };
  }
  if (d?.type === "plan") {
    const first = d.text.split(/\r?\n/)[0] ?? d.text;
    return {
      code: first,
      fullBody: d.text.length > first.length ? d.text : null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => request.truncated ? t("permMetaTruncated") : t("permMetaRedacted"),
    };
  }
  if (d?.type === "plain_text") {
    const text = d.text ?? d.label ?? "";
    const first = text.split(/\r?\n/)[0] ?? text;
    return {
      code: first || null,
      fullBody: text.length > first.length ? text : null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => request.truncated ? t("permMetaTruncated") : t("permMetaRedacted"),
    };
  }
  if (d?.type === "sub_agent") {
    return {
      code: d.subAgentType ?? d.description ?? null,
      fullBody: d.subAgentType && d.description ? d.description : null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => t("permMetaRedacted"),
    };
  }
  if (d?.type === "worktree_setup") {
    return {
      code: d.branchName || d.worktreePath || null,
      fullBody: d.worktreePath && d.branchName ? d.worktreePath : null,
      disclosureTitleKey: "permDisclosureParams",
      disclosureMeta: (t) => t("permMetaRedacted"),
    };
  }
  const unknownPreview = d?.type === "unknown" ? d.preview : undefined;
  const fallback = request.inputPreview ?? unknownPreview ?? request.description ?? request.title;
  const first = fallback ? fallback.split(/\r?\n/)[0] ?? fallback : null;
  return {
    code: first,
    fullBody: fallback && first && fallback.length > first.length ? fallback : (request.inputPreview ?? null),
    disclosureTitleKey: "permDisclosureParams",
    disclosureMeta: (t) => request.truncated ? t("permMetaTruncated") : t("permMetaRedacted"),
  };
}

export function PermissionRequestCard({
  taskId,
  context,
  variant,
  metaParts = [],
  disabled = false,
  onOpenHosts,
  onResolved,
}: {
  taskId: string;
  context: HumanPermissionContextDto;
  variant: "deck" | "detail";
  metaParts?: string[];
  disabled?: boolean;
  onOpenHosts?: () => void;
  onResolved: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [busyChoice, setBusyChoice] = useState<PermissionChoiceId | null>(null);
  const [unconfirmedId, setUnconfirmedId] = useState<string | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);

  const primary = context.requests[0] ?? null;
  const extraCount = Math.max(0, context.requests.length - 1);

  async function submitChoice(request: HumanPermissionRequestDto, choiceId: PermissionChoiceId) {
    if (!context.target || busyChoice !== null || disabled) return;
    setBusyChoice(choiceId);
    setError(null);
    const encodedTask = encodeURIComponent(taskId);
    const encodedReq = encodeURIComponent(request.id);
    try {
      const challenge = await api.request<PermissionChallengeResponseDto>(
        `/api/tasks/${encodedTask}/permissions/${encodedReq}/challenge`,
        {
          method: "POST",
          body: JSON.stringify({
            target: context.target,
            choiceId,
            expectedFingerprint: request.fingerprint,
          }),
        },
      );
      const response = await api.request<PermissionRespondResultDto>(
        `/api/tasks/${encodedTask}/permissions/${encodedReq}/respond`,
        {
          method: "POST",
          body: JSON.stringify({
            confirmToken: challenge.confirmToken,
            target: context.target,
            choiceId,
          }),
        },
      );
      if (response.outcome === "sent_unconfirmed") {
        setUnconfirmedId(request.id);
        onResolved();
      } else {
        setUnconfirmedId(null);
        notify(message("permSubmittedToast"));
        onResolved();
      }
    } catch (err) {
      if (err instanceof ApiError && (err.code === "permission_already_resolved" || err.code === "permission_request_changed")) {
        onResolved();
      }
      setError(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setBusyChoice(null);
    }
  }

  const isBlockedContext = context.blockReason !== null || !context.canRespond;
  const isUnconfirmed = Boolean(primary && unconfirmedId === primary.id);
  const preview = primary ? primaryPreview(primary) : null;
  const toolLabel = primary
    ? (primary.mcp ? `${primary.mcp.server}/${primary.mcp.tool}` : primary.name)
    : null;

  return (
    <div className="perm-card" data-variant={variant} data-blocked={isBlockedContext ? "true" : undefined}>
      {primary ? (
        <>
          <div className="perm-meta-line">
            <span className="perm-tool-ident">
              <ToolIcon request={primary} />
              <strong>{toolLabel}</strong>
              <span className="perm-tool-sub">{t(toolSubtitleKey(primary))}</span>
            </span>
            <span className="perm-meta-sep" aria-hidden="true">·</span>
            <span className={primary.risk === "high" ? "perm-risk-high" : "perm-risk-ro"}>
              {t(primary.risk === "high" ? "permRiskHigh" : "permRiskReadOnly")}
            </span>
            {metaParts.map((part, index) => (
              <span key={`${index}-${part}`} className="perm-meta-extra">
                <span className="perm-meta-sep" aria-hidden="true">·</span>
                <span>{part}</span>
              </span>
            ))}
          </div>

          {preview?.code ? (
            <div className="perm-code-preview">
              <code className="perm-code-line">{preview.code}</code>
              {preview.diffCounts ? (
                <span className="perm-diff-counts tabular-nums">
                  <span className="perm-diff-add">+{preview.diffCounts.added}</span>
                  {" "}
                  <span className="perm-diff-del">−{preview.diffCounts.removed}</span>
                </span>
              ) : null}
            </div>
          ) : null}

          {preview?.fullBody ? (
            <Disclosure
              className="perm-disclosure"
              summary={t(preview.disclosureTitleKey)}
              meta={preview.disclosureMeta(t)}
            >
              {preview.cwd ? <p className="tiny perm-cwd">{t("permCwdPrefix", preview.cwd)}</p> : null}
              <pre className="perm-full-pre">{preview.fullBody}</pre>
            </Disclosure>
          ) : null}
        </>
      ) : null}

      {isUnconfirmed ? (
        <p className="note perm-status-note" role="status">{t("permSentUnconfirmed")}</p>
      ) : null}

      {error ? (
        <p className="note bad perm-status-note" role="alert">{display(error, language)}</p>
      ) : null}

      {isBlockedContext ? (
        <div className="perm-degraded" role="status">
          <p className="perm-degraded-reason">
            <Lock size={14} aria-hidden="true" />
            <span>
              {context.blockReason
                ? contextBlockMessage(context.blockReason, context.hostName, t)
                : t("permBlockSnapshotStale")}
            </span>
          </p>
          <div className="perm-degraded-actions">
            {context.blockReason === "host_disabled" && onOpenHosts ? (
              <Button type="button" size="sm" variant="ghost" onClick={onOpenHosts}>
                {t("permEnableOnHosts")}
              </Button>
            ) : null}
            {context.blockReason === "snapshot_stale" ? (
              <Button type="button" size="sm" variant="outline" onClick={onResolved}>
                {t("permRefreshStatus")}
              </Button>
            ) : null}
            {context.paseoUrl ? (
              <Button size="sm" variant="outline" asChild>
                <a href={context.paseoUrl} target="_blank" rel="noreferrer noopener">
                  {t("permHandleInPaseo")}
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              </Button>
            ) : null}
          </div>
        </div>
      ) : primary ? (
        <>
          {!primary.canAllow && primary.allowBlockReason ? (
            <p className="perm-partial-note" role="status">
              <Lock size={14} aria-hidden="true" />
              <span>{allowBlockMessage(primary.allowBlockReason, t)}</span>
            </p>
          ) : null}

          <div className="perm-action-row">
            <div className="perm-action-buttons">
              {primary.canAllow ? (
                primary.holdMs > 0 ? (
                  <HoldConfirmButton
                    holdMs={primary.holdMs}
                    disabled={disabled || isUnconfirmed || busyChoice !== null}
                    busy={busyChoice === "allow"}
                    onConfirm={() => { void submitChoice(primary, "allow"); }}
                  />
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={disabled || isUnconfirmed || busyChoice !== null}
                    onClick={() => { void submitChoice(primary, "allow"); }}
                  >
                    {busyChoice === "allow" ? t("permSending") : t("permAllowClick")}
                  </Button>
                )
              ) : null}

              {primary.canDeny ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled || isUnconfirmed || busyChoice !== null}
                  onClick={() => { void submitChoice(primary, "deny"); }}
                >
                  {busyChoice === "deny" ? t("permSending") : t("permDeny")}
                </Button>
              ) : null}

              {context.paseoUrl && (variant === "detail" || !primary.canAllow) ? (
                <Button size="sm" variant="ghost" asChild>
                  <a href={context.paseoUrl} target="_blank" rel="noreferrer noopener">
                    {t(primary.canAllow ? "permViewInPaseo" : "permHandleInPaseo")}
                    <ExternalLink size={13} aria-hidden="true" />
                  </a>
                </Button>
              ) : null}
            </div>

            {primary.canAllow ? (
              <span className="tiny perm-action-hint">
                {t(primary.holdMs > 0 ? "permHoldHint" : "permAllowReadOnlyHint")}
              </span>
            ) : null}
          </div>
        </>
      ) : null}

      {extraCount > 0 ? (
        <p className="tiny perm-extra-count">{t("permPendingCountMore", extraCount)}</p>
      ) : null}
    </div>
  );
}
