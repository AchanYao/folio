import type { ErrorCatalog } from "./types.js";

/** Paseo host connections. */
export const connectionErrors = {
  "connection.unsupported_driver_capability": { zh: "此执行驱动不支持此操作。", en: "This execution driver does not support this operation." },
  "connection.webhook_no_worktree": { zh: "Webhook 执行目标不支持独立 Worktree。", en: "Webhook execution targets do not support isolated worktrees." },
  "connection.invalid_webhook_field": { zh: "Webhook 配置字段无效：{field}。", en: "Invalid Webhook configuration field: {field}." },
  "connection.webhook_conflict": { zh: "Webhook 配置已变化，请刷新后重试。", en: "The Webhook configuration changed. Refresh and try again." },
  "connection.webhook_credentials_missing": { zh: "无法读取本轮 Webhook 的凭据快照，不能安全保存文本。", en: "This run's Webhook credential snapshot is unavailable; text cannot be saved safely." },
  "connection.webhook_artifact_href": { zh: "产物链接不能包含凭据。", en: "Artifact links must not contain credentials." },
  "connection.webhook_credential_field": { zh: "此字段不能包含凭据：{field}。", en: "This field must not contain credentials: {field}." },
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
