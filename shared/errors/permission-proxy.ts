import type { ErrorCatalog } from "./types.js";

/** Human-gated in-app Paseo permission proxy errors. */
export const permissionProxyErrors = {
  "permission.passphrase_required": {
    zh: "需要开启真实站点口令（且非示例模式）后才能在站内代理工具权限。",
    en: "In-app tool permission proxy requires a real site passphrase outside demo mode.",
  },
  "permission.host_disabled": {
    zh: "该宿主机未开启站内工具权限代理，请在宿主机配置页显式开启或在 Paseo 中处理。",
    en: "In-app tool permission proxy is disabled for this host. Enable it on the host page or handle the request in Paseo.",
  },
  "permission.target_not_bound": {
    zh: "该权限请求未绑定当前任务的开放运行或派发会话。",
    en: "This permission request is not bound to an open run or dispatch on this task.",
  },
  "permission.target_stale": {
    zh: "宿主机端点已变更，请刷新后重试。",
    en: "The host endpoint has changed. Refresh and try again.",
  },
  "permission.already_resolved": {
    zh: "该权限请求已被处理或不再待批，界面将同步最新状态。",
    en: "This permission request has already been resolved or is no longer pending.",
  },
  "permission.request_changed": {
    zh: "权限请求内容或指纹已变化，请核对最新内容后再操作。",
    en: "The permission request changed since it was rendered. Review the latest details before acting.",
  },
  "permission.challenge_invalid": {
    zh: "本次确认挑战已失效、过期或已被使用，请重新确认。",
    en: "This confirmation challenge expired, was already used, or does not match the request. Confirm again.",
  },
  "permission.response_in_progress": {
    zh: "该权限请求正在处理或已发出等待确认，请勿重复提交。",
    en: "A response for this permission request is already in flight or awaiting confirmation.",
  },
  "permission.choice_not_allowed": {
    zh: "当前权限请求不支持该站内动作，请在 Paseo 中处理。",
    en: "This action is not allowed in Folio for this permission request. Handle it in Paseo instead.",
  },
  "permission.host_unreachable": {
    zh: "宿主机当前离线或发送前断联，本次决定未发出。恢复连接后可重新确认。",
    en: "The host is offline or disconnected before sending; no decision was sent. Try again once reconnected.",
  },
  "permission.host_unsupported": {
    zh: "当前宿主机连接不支持站内转发工具权限响应，请在 Paseo 中处理。",
    en: "This host connection does not support forwarding permission responses from Folio. Handle it in Paseo.",
  },
  "permission.create_host_optin_forbidden": {
    zh: "新建宿主机时不能直接开启站内权限代理，请创建后再单独显式开启。",
    en: "In-app permission proxy cannot be enabled when creating a host. Enable it explicitly after creation.",
  },
  "permission.retarget_optin_forbidden": {
    zh: "变更宿主机端点会自动关闭站内权限代理，不能在同一请求中同时开启。",
    en: "Changing a host endpoint resets in-app permission proxy to off; it cannot be enabled in the same request.",
  },
  "permission.unsupported_field": {
    zh: "包含不允许的字段：{label}。",
    en: "Unsupported field: {label}.",
  },
} as const satisfies ErrorCatalog;
