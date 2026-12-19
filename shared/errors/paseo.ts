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
} as const satisfies ErrorCatalog;