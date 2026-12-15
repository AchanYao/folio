import type { ErrorCatalog } from "./types.js";

/** Paseo host connections. */
export const connectionErrors = {
  "connection.cwd_empty": { zh: "工作目录不能为空。", en: "Working directory cannot be empty." },
  "connection.not_live": { zh: "宿主机当前未连接。", en: "The host is not connected." },
  "connection.branches_unavailable": { zh: "暂时读不到分支。", en: "Could not read branches right now." },
} as const satisfies ErrorCatalog;
