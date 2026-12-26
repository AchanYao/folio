import type { ErrorCatalog } from "./types.js";

/** Paseo host connections. */
export const connectionErrors = {
  "connection.cwd_empty": { zh: "工作目录不能为空。", en: "Working directory cannot be empty." },
  "connection.not_live": { zh: "宿主机当前未连接。", en: "The host is not connected." },
  "connection.branches_unavailable": { zh: "暂时读不到分支。", en: "Could not read branches right now." },
  "connection.pairing_link_relay_only": { zh: "只有中继宿主机支持复制配对链接。", en: "Only relay hosts support copying a pairing link." },
  "connection.pairing_link_unavailable": { zh: "当前宿主机配置不完整，无法生成配对链接。", en: "This host configuration is incomplete, so a pairing link cannot be generated." },
  "connection.agent_not_found": { zh: "宿主机上找不到该会话。", en: "Session not found on this host." },
  "connection.activity_unavailable": { zh: "暂时读不到该会话的近期动态。", en: "Could not load recent session activity right now." },
  "connection.reorder_invalid": { zh: "宿主机排序参数无效或包含重复项。", en: "Host order payload is invalid or contains duplicates." },
  "connection.reorder_stale": { zh: "宿主机列表已发生变化，请刷新后重试。", en: "The host list has changed. Refresh and try again." },
} as const satisfies ErrorCatalog;
