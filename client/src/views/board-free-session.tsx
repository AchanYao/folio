import { ExternalLink } from "lucide-react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { BoardFreeSession, FreeSessionChipKind } from "@/features/board/free-sessions";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";

const CARD_CHIP_KEY: Record<FreeSessionChipKind, MessageKey> = {
  running: "freeSessionRunning",
  initializing: "freeSessionStarting",
  permission: "freeSessionPermission",
  error: "freeSessionError",
  finished_turn: "freeSessionFinished",
  idle: "freeSessionIdle",
};

const ROW_CHIP_KEY: Record<FreeSessionChipKind, MessageKey> = {
  running: "agentExecutionRunning",
  initializing: "hostSessionStarting",
  permission: "agentExecutionPermission",
  error: "hostSessionError",
  finished_turn: "hostSessionFinished",
  idle: "hostSessionIdle",
};

const CHIP_TONE: Record<FreeSessionChipKind, string> = {
  running: "running",
  initializing: "starting",
  permission: "permission",
  error: "execution_error",
  finished_turn: "awaiting_review",
  idle: "awaiting_review",
};

export function FreeSessionCard({
  session,
  archiving = false,
  dragging = false,
  onPointerDown,
  onClick,
  onKeyDown,
  onDragStart,
  onContextMenu,
}: {
  session: BoardFreeSession;
  archiving?: boolean;
  dragging?: boolean;
  onPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  onClick?: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onDragStart?: (event: ReactDragEvent<HTMLElement>) => void;
  onContextMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  const t = useTranslator();
  const model = session.model || session.provider;
  const state = {
    "data-free-session": "true",
    "data-archivable": session.archivable ? "true" : undefined,
    "data-archiving": archiving ? "true" : undefined,
    "data-dragging": dragging ? "true" : undefined,
    "aria-busy": archiving || undefined,
    onPointerDown,
    onClick,
    onKeyDown,
    onDragStart,
    onContextMenu,
  };
  const body = (
    <>
      <div className="task-card-top">
        <span className="task-card-lead"><span className="tiny">{session.projectName}</span></span>
        <span className="chips free-session-chips">
          <span className="chip">{t("freeSessionBadge")}</span>
          <span className="chip" data-kind={CHIP_TONE[session.chipKind]}>{archiving ? t("freeSessionArchiving") : t(CARD_CHIP_KEY[session.chipKind])}</span>
        </span>
      </div>
      <h3 className="free-session-title">{session.title}</h3>
      <div className="task-agent-row" title={`${session.hostName} · ${model}`}>
        <span className="task-agent-host">{session.hostName}</span>
        <span className="task-agent-sep" aria-hidden="true">·</span>
        <span className="task-agent-label">{model}</span>
        {session.paseoUrl
          ? <ExternalLink className="task-agent-link" size={12} aria-hidden="true" />
          : <span className="task-agent-link" aria-hidden="true" />}
      </div>
    </>
  );
  if (!session.paseoUrl) {
    return (
      <article className="task-card-shell free-session-card" {...state} data-readonly="true" aria-label={`${t("freeSessionBadge")} · ${session.title}`}>
        {body}
      </article>
    );
  }
  return (
    <a
      className="task-card-shell free-session-card"
      {...state}
      href={session.paseoUrl}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${session.title} · ${t("freeSessionOpenPaseo")}`}
    >
      {body}
    </a>
  );
}

export function FreeSessionRow({ session }: { session: BoardFreeSession }) {
  const t = useTranslator();
  const language = useLanguage();
  const model = session.model || session.provider;
  const summary = (
    <>
      <div className="task-row-title free-session-row-title">
        <span className="row-title">{session.title}</span>
        <span className="chip">{t("freeSessionBadge")}</span>
      </div>
      <div className="free-session-meta" title={`${session.hostName} · ${model}`}>
        <span className="task-agent-host">{session.hostName}</span>
        <span className="task-agent-sep" aria-hidden="true">·</span>
        <span className="task-agent-label">{model}</span>
      </div>
    </>
  );
  return (
    <tr className="free-session-row" data-free-session="true">
      <td><span className="chip" data-kind={CHIP_TONE[session.chipKind]}>{t(ROW_CHIP_KEY[session.chipKind])}</span></td>
      <td>
        {session.paseoUrl ? (
          <a
            className="free-session-row-link"
            href={session.paseoUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${session.title} · ${session.hostName} · ${model} · ${t("freeSessionOpenPaseo")}`}
          >
            {summary}
          </a>
        ) : <div className="free-session-row-link" data-readonly="true">{summary}</div>}
      </td>
      <td>—</td>
      <td>{formatWhen(session.updatedAt, language)}</td>
    </tr>
  );
}
