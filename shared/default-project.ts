/** Stable id for the project that owns tasks with no other home. Name and settings may change. */
export const DEFAULT_PROJECT_ID = "prj_folio_task";

/** Initial name only. A rename must stick; identity stays on DEFAULT_PROJECT_ID. */
export const DEFAULT_PROJECT_NAME = "folio-task";

/** Zero-config default chat/task directory resolved per host via Paseo `ensureDefaultTaskDirectory`. */
export const DEFAULT_CHAT_CWD_ALIAS = "~/.folio/tasks";

/** Recognizes the zero-config `~/.folio/tasks` alias across POSIX/Windows separators. */
export function isDefaultChatCwdAlias(value: string | null | undefined): boolean {
  const normalized = (value ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized === DEFAULT_CHAT_CWD_ALIAS;
}
