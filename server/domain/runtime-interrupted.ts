import type { FolioLanguage } from "@shared/dto/common.js";
import type { RuntimeInterruptedCause, RuntimeInterruptedInfo } from "@shared/dto/workflow.js";

export const MAX_INTERRUPTED_RESUMES = 2;

const CAUSES: readonly RuntimeInterruptedCause[] = [
  "unsafe_tool", "unverified_timeline", "resume_limit", "resume_unconfirmed", "resume_failed", "blocked_state",
];
const CAUSE_SET = new Set<string>(CAUSES);

export function parseRuntimeInterrupted(raw: string | null | undefined): RuntimeInterruptedInfo | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value.cause !== "string" || !CAUSE_SET.has(value.cause)) return null;
  const attempts = typeof value.attempts === "number" && Number.isFinite(value.attempts) ? Math.max(0, Math.floor(value.attempts)) : 0;
  const maxAttempts = typeof value.maxAttempts === "number" && Number.isFinite(value.maxAttempts) ? Math.max(1, Math.floor(value.maxAttempts)) : MAX_INTERRUPTED_RESUMES;
  return {
    cause: value.cause as RuntimeInterruptedCause,
    toolName: typeof value.toolName === "string" && value.toolName.trim() ? value.toolName : null,
    detail: typeof value.detail === "string" && value.detail.trim() ? value.detail : null,
    attempts,
    maxAttempts,
    at: typeof value.at === "string" ? value.at : "",
  };
}

export function runtimeInterruptedText(info: RuntimeInterruptedInfo, language: FolioLanguage = "zh-CN", withNextStep = false): string {
  const next = withNextStep
    ? language === "en"
      ? " Continue in Paseo, or approve or send back in Folio."
      : "可在 Paseo 继续对话，或在 Folio 里通过或打回。"
    : "";
  const detailSuffix = info.detail ? (language === "en" ? ` (${info.detail})` : `（${info.detail}）`) : "";
  switch (info.cause) {
    case "unsafe_tool":
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection and was not resumed automatically: it stopped during an edit, external side effect, or an operation outside the read-only/local-check allowlist${detailSuffix}.${next}`
        : `运行中回合被宿主机重启或进程回收打断，未自动续跑：中断点涉及写入、外部副作用或未列入只读/本地校验白名单的操作${detailSuffix}。${next}`;
    case "unverified_timeline":
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection and was not resumed automatically: the end of the last turn could not be verified.${next}`
        : `运行中回合被宿主机重启或进程回收打断，未自动续跑：无法核实最后回合是否已正常收尾。${next}`;
    case "resume_limit":
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection. Automatic resume reached its limit (${info.attempts}/${info.maxAttempts}), so no further resume was sent.${next}`
        : `运行中回合被宿主机重启或进程回收打断，自动续跑已达上限（${info.attempts}/${info.maxAttempts}），未再次续跑。${next}`;
    case "resume_unconfirmed":
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection. The automatic resume for this interruption snapshot was not confirmed and was not sent again.${next}`
        : `运行中回合被宿主机重启或进程回收打断，同一中断快照的自动续跑结果未确认，未重复发送。${next}`;
    case "resume_failed":
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection. The automatic resume message failed to send${detailSuffix}.${next}`
        : `运行中回合被宿主机重启或进程回收打断，自动续跑指令发送失败${detailSuffix}。${next}`;
    case "blocked_state": {
      const reason = blockedStateReason(info.detail, language);
      return language === "en"
        ? `The running turn was interrupted by a host restart or process collection, but the current run state does not allow an automatic resume (${reason}).${next}`
        : `运行中回合被宿主机重启或进程回收打断，当前运行状态不允许自动续跑（${reason}）。${next}`;
    }
  }
}

export function blockedStateReason(detail: string | null, language: FolioLanguage): string {
  const map: Record<string, [string, string]> = {
    human_blocked: ["任务处于人工受阻", "the task is manually blocked"],
    external_session: ["外部接管会话", "the session is externally attached"],
    auto_reject_parked: ["自动打回已达上限挂起", "automatic send-backs are paused at their limit"],
    endpoint_changed: ["宿主机端点已变更", "the host endpoint changed"],
    pending_permission: ["存在待处理权限", "a permission request is pending"],
    not_current: ["运行已不是当前运行", "the run is no longer current"],
  };
  const found = detail ? map[detail] : undefined;
  if (found) return language === "en" ? found[1] : found[0];
  return detail ?? (language === "en" ? "current state" : "当前状态受限");
}
