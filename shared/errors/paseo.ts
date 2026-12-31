import type { ErrorCatalog } from "./types.js";

/** Daemon endpoints, pairing links and the schedule-run import flow. */
export const paseoErrors = {
  "daemon.url_invalid": {
    zh: "端点不是合法的 URL。",
    en: "The endpoint is not a valid URL.",
    hint: {
      zh: "建议格式是 ws://127.0.0.1:6767/ws。这只是官方文档里的默认值，请改成你本机 Paseo 实际监听的地址。",
      en: "The suggested form is ws://127.0.0.1:6767/ws. That is only the default in the official docs; change it to the address your local Paseo actually listens on.",
    },
  },
  "daemon.url_scheme": {
    zh: "只接受 ws:// 或 wss://。",
    en: "Only ws:// or wss:// is accepted.",
    hint: {
      zh: "官方 SDK 通过 WebSocket 连接守护进程，路径以 /ws 结尾。",
      en: "The official SDK connects to the daemon over WebSocket, with a path ending in /ws.",
    },
  },
  "daemon.url_credentials": {
    zh: "不要把密码写进 URL。",
    en: "Do not put the password in the URL.",
    hint: {
      zh: "密码填在单独的密码栏。它只写在服务器的 secrets 文件里，不会回到浏览器。",
      en: "Enter the password in the separate password field. It is stored only in the server's secrets file and never returns to the browser.",
    },
  },
  "daemon.loopback_only": {
    zh: "只连接环回地址上的守护进程。",
    en: "Only daemons on loopback addresses are connected.",
    hint: {
      zh: "Folio 不会去连公网或其他机器。请使用 127.0.0.1、localhost 或 ::1。",
      en: "Folio does not connect to the public internet or other machines. Use 127.0.0.1, localhost, or ::1.",
    },
  },
  "daemon.url_path": {
    zh: "路径需要以 /ws 结尾。",
    en: "The path must end with /ws.",
    hint: {
      zh: "例如 ws://127.0.0.1:6767/ws。端口以你本机的 Paseo 配置为准，6767 不是已确认的值。",
      en: "For example, ws://127.0.0.1:6767/ws. Use the port from your local Paseo configuration; 6767 is not a confirmed value.",
    },
  },
  "connection.endpoint_empty": {
    zh: "端点不能为空。",
    en: "The endpoint cannot be empty.",
    hint: {
      zh: "本机填 WebSocket。其他设备粘贴配对链接。",
      en: "For this machine, enter the WebSocket address. For another device, paste the pairing link.",
    },
  },
  "connection.relay_required": {
    zh: "这台机器以外的守护进程请用中继配对链接。",
    en: "Daemons on other machines must use a relay pairing link.",
    hint: {
      zh: "在那台设备上运行 paseo daemon pair，或在 Paseo 桌面端打开「配对设备」并启用 relay，然后把完整配对链接粘贴到这里。钥匙保存在服务器的 secrets 文件中，常规列表与日志不会回显。本机守护进程仍用环回地址上的 ws://…/ws。",
      en: "Run paseo daemon pair on that device, or open “Pair device” in the Paseo desktop app and enable relay, then paste the full pairing link here. The key is stored in the server's secrets file and is not echoed in standard lists or logs. The local daemon still uses ws://…/ws on a loopback address.",
    },
  },
  "connection.offer_missing": {
    zh: "配对链接里没有 offer。",
    en: "The pairing link has no offer.",
    hint: {
      zh: "链接里需要有 #offer=。请重新从那台设备复制完整链接。",
      en: "The link must contain #offer=. Copy the full link from that device again.",
    },
  },
  "connection.offer_unparsable": {
    zh: "配对链接无法解析。",
    en: "The pairing link cannot be parsed.",
    hint: {
      zh: "请粘贴完整链接，形如 https://app.paseo.sh/#offer=…。不要只粘贴一半，也不要把钥匙写进普通的 ws:// 地址。",
      en: "Paste the full link, like https://app.paseo.sh/#offer=…. Do not paste half of it, and do not put the key in a plain ws:// address.",
    },
  },
  "connection.relay_uri_unparsable": {
    zh: "中继地址无法解析。",
    en: "The relay address cannot be parsed.",
    hint: {
      zh: "使用配对链接，或官方的 relay://主机:端口/会话?key=… 形式。",
      en: "Use a pairing link, or the official relay://host:port/session?key=… form.",
    },
  },
  "connection.relay_endpoint_invalid": {
    zh: "配对链接里的中继地址无效。",
    en: "The relay address in the pairing link is invalid.",
    hint: {
      zh: "中继端点需要是主机和端口，例如 relay.paseo.sh:443。请在那台设备上重新生成配对链接。",
      en: "The relay endpoint must be a host and port, such as relay.paseo.sh:443. Generate a new pairing link on that device.",
    },
  },
  "paseo.branches_unavailable": { zh: "这条连接不能读取分支。", en: "This connection cannot read branches." },
  "paseo.project_gone": { zh: "项目不存在或已删除，请重新选择。", en: "The project does not exist or was deleted. Choose another one." },
  "paseo.preview_required": { zh: "请先预览这次运行。", en: "Preview this run first." },
  "paseo.preview_stale": { zh: "来源已变化，请重新预览后再确认。", en: "The source changed. Preview it again before confirming." },
  "paseo.source_mismatch": {
    zh: "读到的定时任务与请求的来源不一致，没有转为待办。",
    en: "The schedule read back does not match the requested source, so no task was created.",
  },
  "paseo.run_not_found": { zh: "找不到这次运行记录。", en: "That run record was not found." },
  "paseo.run_not_succeeded": { zh: "只有成功的运行可以转为待办。", en: "Only successful runs can become tasks." },
  "paseo.run_output_empty": { zh: "这次运行没有可保存的输出。", en: "This run has no output to save." },
  "paseo.run_source_too_long": { zh: "这次运行的来源信息过长，无法保存。", en: "This run's source details are too long to save." },
  "paseo.source_unsafe": {
    zh: "{label}含有不能原样保存的凭据，没有转为待办。",
    en: "{label} contains credentials that cannot be saved as-is, so no task was created.",
  },
  "paseo.run_read_timeout": {
    zh: "读取这次运行超时，没有转为待办。请稍后再试。",
    en: "Reading this run timed out, so no task was created. Try again later.",
  },
  "paseo.run_read_failed": { zh: "读取这次运行失败，没有转为待办。", en: "Reading this run failed, so no task was created." },
  "paseo.schedule_mcp_servers": { zh: "定时任务不接受 mcpServers。", en: "Schedules do not accept mcpServers." },
  "paseo.schedule_missing": { zh: "Paseo 没有返回这一定时任务。", en: "Paseo did not return this schedule." },
  "paseo.schedule_timeout": {
    zh: "请求超时，结果未知，请刷新确认后再操作，避免重复执行",
    en: "Request timed out; the result is unknown. Refresh and confirm before acting again to avoid duplicate execution.",
    hint: {
      zh: "超时不代表宿主机没有执行。请刷新确认后再操作，不要立刻重试。",
      en: "A timeout does not mean the host did not execute. Refresh and confirm before acting again; do not retry immediately.",
    },
  },
  "workspace.not_found": { zh: "找不到这个工作区。", en: "That workspace was not found." },
  "workspace.host_offline": { zh: "宿主机当前离线，无法操作工作区。", en: "The host is offline and cannot operate on workspaces right now." },
  "workspace.owned_by_active_task": {
    zh: "该工作区正由进行中的任务「{taskTitle}」占用，请走任务关闭或完成归档流程。",
    en: "This workspace is owned by active task \"{taskTitle}\". Close or complete the task instead of archiving directly.",
  },
  "workspace.archive_unsupported": {
    zh: "当前宿主机不支持归档前安全检查，已阻止直接归档。",
    en: "This host does not support pre-archive safety inspection, so direct archiving is blocked.",
  },
  "workspace.archive_inspect_failed": {
    zh: "归档前安全检查失败，未执行归档。",
    en: "Pre-archive safety inspection failed; the workspace was not archived.",
  },
  "workspace.archive_blocked": {
    zh: "工作区存在运行中 Agent 或未提交改动，已阻止归档。",
    en: "Archiving was blocked because the workspace has active agents or uncommitted changes.",
  },
  "workspace.archive_canceled": {
    zh: "宿主机取消了本次工作区归档。",
    en: "The host canceled archiving this workspace.",
  },
  "workspace.archive_failed": {
    zh: "工作区归档失败。",
    en: "Failed to archive the workspace.",
  },
  "workspace.undo_archive_unsupported": {
    zh: "当前宿主机不支持撤销工作区归档。",
    en: "This host does not support undoing workspace archive.",
  },
  "workspace.undo_archive_failed": {
    zh: "撤销工作区归档失败。",
    en: "Failed to undo workspace archive.",
  },
  "workspace.recovery_unsupported": {
    zh: "当前宿主机不支持工作区恢复。",
    en: "This host does not support workspace recovery.",
  },
  "workspace.recovery_inspect_failed": {
    zh: "检查工作区恢复状态失败。",
    en: "Workspace recovery inspection failed.",
  },
  "workspace.restore_failed": {
    zh: "工作区恢复失败或该工作区当前不可恢复。",
    en: "Failed to restore the workspace or recovery is unavailable.",
  },
  "workspace.rename_failed": {
    zh: "重命名工作区失败。",
    en: "Failed to rename the workspace.",
  },
  "workspace.create_failed": {
    zh: "创建工作区失败。",
    en: "Failed to create the workspace.",
  },
  "workspace.directory_outside": {
    zh: "目录查询超出当前工作区范围。",
    en: "Directory lookup escaped the workspace root.",
  },
  "agent_control.owned_by_task": {
    zh: "该 Agent 正由受管任务「{taskTitle}」持有，请前往任务纸面操作。",
    en: "This agent is managed by task \"{taskTitle}\". Open the task sheet to control it.",
  },
  "agent_control.archived": {
    zh: "该 Agent 已归档，请先恢复后再操作。",
    en: "This agent is archived. Restore it before sending or modifying it.",
  },
  "agent_control.restore_unsupported": {
    zh: "宿主机未能恢复该已归档 Agent。",
    en: "The host could not restore this archived agent.",
  },
  "agent_control.cross_provider_requires_message": {
    zh: "跨 Provider 切换必须随下一条消息一同生效。",
    en: "Switching providers requires sending a continuation message.",
  },
  "agent_control.provider_switch_queue_only": {
    zh: "跨 Provider 切换仅支持排队（queue），不能中途纠偏（steer）。",
    en: "Cross-provider switching only supports queue mode, not steer.",
  },
  "agent_control.provider_switch_unsupported": {
    zh: "当前宿主机不支持跨 Provider 切换。",
    en: "This host does not support cross-provider switching.",
  },
  "agent_control.config_apply_failed": {
    zh: "应用模型配置失败。",
    en: "Failed to apply agent configuration.",
  },
  "agent_control.rewind_unsupported": {
    zh: "当前 Agent 或 Provider 不支持所选回退模式。",
    en: "The current agent or provider does not support the requested rewind mode.",
  },
  "agent_control.rewind_busy": {
    zh: "Agent 正在运行中，请先停止后再回退。",
    en: "Stop the running agent before rewinding.",
  },
  "agent_control.rewind_confirm_required": {
    zh: "涉及工作区文件回退时必须完成二次确认。",
    en: "Rewinding workspace files requires explicit confirmation.",
  },
  "agent_control.rewind_failed": {
    zh: "回退对话失败。",
    en: "Failed to rewind the agent.",
  },
  "agent_control.fork_unsupported": {
    zh: "当前宿主机不支持对话分叉。",
    en: "This host does not support conversation forking.",
  },
  "agent_control.fork_failed": {
    zh: "创建分叉会话失败。",
    en: "Failed to fork the agent session.",
  },
  "agent_control.upload_unsupported": {
    zh: "当前宿主机不支持附件上传。",
    en: "This host does not support file attachment uploads.",
  },
  "agent_control.upload_busy": {
    zh: "当前上传通道繁忙，请稍候再试。",
    en: "Upload capacity is busy. Please try again in a moment.",
  },
  "agent_control.upload_receipt_invalid": {
    zh: "附件上传凭证已过期或与当前宿主机连接不匹配，请重新上传。",
    en: "The attachment upload receipt has expired or does not match the current host connection. Please upload again.",
  },
  "agent_control.upload_too_many": {
    zh: "单条消息最多附带 10 个附件。",
    en: "A single message can include at most 10 attachments.",
  },
  "agent_control.upload_failed": {
    zh: "附件上传到宿主机失败。",
    en: "Failed to upload the attachment to the host.",
  },
  "agent_control.queue_action_failed": {
    zh: "排队消息操作失败或该消息已开始执行。",
    en: "Queue action failed or the message is already dispatching.",
  },
  "agent_control.cancel_failed": {
    zh: "停止 Agent 失败。",
    en: "Failed to stop the agent.",
  },
} as const satisfies ErrorCatalog;