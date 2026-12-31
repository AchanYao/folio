import type { ErrorCatalog } from "./types.js";

/** Human-only workspace file explorer, editor save, and read-only Git diff errors. */
export const workspaceToolsErrors = {
  "workspace_tools.unavailable": {
    zh: "当前任务没有可用的活跃 Paseo 工作区。",
    en: "No active Paseo workspace is available for this task.",
  },
  "workspace_tools.archived": {
    zh: "当前工作区已归档或正在归档，无法读取或修改文件。",
    en: "This workspace is archived or archiving and cannot be inspected or edited.",
  },
  "workspace_tools.stale_run": {
    zh: "任务的当前运行已切换，请刷新工作区视图后再操作。",
    en: "The task's active run has changed. Refresh the workspace view before continuing.",
  },
  "workspace_tools.bad_path": {
    zh: "文件路径不合法或超出当前工作区范围。",
    en: "The file path is invalid or outside the current workspace.",
  },
  "workspace_tools.file_not_found": {
    zh: "工作区中找不到该文件或目录。",
    en: "That file or directory was not found in the workspace.",
  },
  "workspace_tools.file_missing": {
    zh: "目标文件已不存在，已中止写入，不会自动新建文件。",
    en: "The target file no longer exists. Writing was aborted without creating a new file.",
  },
  "workspace_tools.file_conflict": {
    zh: "文件已被外部更新，已中止写入以防覆盖最新内容。",
    en: "The file was modified externally. Saving was aborted to avoid overwriting newer changes.",
  },
  "workspace_tools.too_large": {
    zh: "文件内容超过 512 KiB 限制，无法在线保存。",
    en: "File content exceeds the 512 KiB limit and cannot be saved inline.",
  },
  "workspace_tools.binary_not_editable": {
    zh: "二进制文件不支持在线编辑。",
    en: "Binary files cannot be edited inline.",
  },
  "workspace_tools.demo_readonly": {
    zh: "示例模式下不允许修改工作区文件。",
    en: "Editing workspace files is disabled in demo mode.",
  },
  "workspace_tools.write_failed": {
    zh: "保存文件失败：{detail}",
    en: "Failed to save the file: {detail}",
  },
  "workspace_tools.write_outcome_unknown": {
    zh: "保存请求超时或连接中断，结果未知。请重新读取文件核对后再决定是否重试，系统不会自动重发。",
    en: "The save request timed out or disconnected; the outcome is unknown. Reload the file to verify before retrying; Folio does not retry automatically.",
  },
  "workspace_tools.read_failed": {
    zh: "读取工作区内容失败：{detail}",
    en: "Failed to read workspace data: {detail}",
  },
  "workspace_tools.diff_mode_invalid": {
    zh: "对比模式只支持 uncommitted、base 或 all。",
    en: "Diff mode must be uncommitted, base, or all.",
  },
} as const satisfies ErrorCatalog;
