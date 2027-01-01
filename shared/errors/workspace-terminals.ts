import type { ErrorCatalog } from "./types.js";

/** Human-only interactive workspace terminal errors. */
export const workspaceTerminalsErrors = {
  "workspace_terminals.demo_readonly": {
    zh: "示例模式下禁用交互式终端。",
    en: "Interactive terminals are disabled in demo mode.",
  },
  "workspace_terminals.unsupported": {
    zh: "当前宿主机版本不支持工作区终端。",
    en: "The connected host version does not support workspace terminals.",
  },
  "workspace_terminals.limit_reached": {
    zh: "当前工作区终端数量已达上限（最多 {max} 个），请先关闭不再使用的终端。",
    en: "This workspace already has the maximum number of terminals ({max}). Close an unused terminal first.",
  },
  "workspace_terminals.not_found": {
    zh: "当前工作区中找不到该终端，可能已关闭或不属于当前工作区。",
    en: "That terminal was not found in the current workspace or has already exited.",
  },
  "workspace_terminals.too_many_tickets": {
    zh: "终端连接请求过于频繁，请稍后重试。",
    en: "Too many pending terminal connection tickets. Try again shortly.",
  },
  "workspace_terminals.too_many_connections": {
    zh: "当前活跃终端连接数已达上限，请关闭部分终端标签后重试。",
    en: "Active terminal connection limit reached. Close a terminal tab and try again.",
  },
  "workspace_terminals.busy": {
    zh: "宿主机终端流通道已满，请关闭其他终端会话后重试。",
    en: "The host has no available terminal stream slots. Close another terminal session and try again.",
  },
  "workspace_terminals.invalid_size": {
    zh: "终端行列尺寸无效（列需在 20–500，行需在 5–200）。",
    en: "Invalid terminal dimensions (cols must be 20–500, rows must be 5–200).",
  },
  "workspace_terminals.create_failed": {
    zh: "新建终端失败：{detail}",
    en: "Failed to create terminal: {detail}",
  },
  "workspace_terminals.kill_failed": {
    zh: "关闭终端失败：{detail}",
    en: "Failed to close terminal: {detail}",
  },
  "workspace_terminals.list_failed": {
    zh: "读取工作区终端列表失败：{detail}",
    en: "Failed to list workspace terminals: {detail}",
  },
} as const satisfies ErrorCatalog;
