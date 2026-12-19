import type { ErrorCatalog } from "./types.js";

/** Connection diagnostics and Paseo bridge errors explained for the human interface. */
export const hostErrors = {
  "host.relay_key_invalid": {
    zh: "配对钥匙无法使用。",
    en: "The pairing key cannot be used.",
    hint: {
      zh: "请重新从那台设备复制完整配对链接。钥匙保存在服务器的 secrets 文件中，常规列表与日志不会回显。",
      en: "Copy the full pairing link from that device again. The key is stored in the server's secrets file and is not echoed in standard lists or logs.",
    },
  },
  "host.relay_failed": {
    zh: "中继没有接通。",
    en: "The relay did not connect.",
    hint: {
      zh: "确认那台设备已经启用 relay，并且粘贴的是完整配对链接。链接相当于钥匙，保存在服务器的 secrets 文件中，常规列表与日志不会回显。直连仍然只接受本机环回地址。",
      en: "Confirm that device has relay enabled and that you pasted the full pairing link. The link acts as a key, is stored in the server's secrets file, and is not echoed in standard lists or logs. Direct connections still accept only local loopback addresses.",
    },
  },
  "host.daemon_unreachable": {
    zh: "连不上这个地址。",
    en: "Cannot reach this address.",
    hint: {
      zh: "ws://127.0.0.1:6767/ws 只是官方文档里的建议值，不一定是你本机的配置。先确认 Paseo 守护进程已启动，再把端点改成它实际监听的 WebSocket，路径以 /ws 结尾。",
      en: "ws://127.0.0.1:6767/ws is only the value suggested in the official docs and may not match your machine. Confirm the Paseo daemon is running, then change the endpoint to the WebSocket it actually listens on, with a path ending in /ws.",
    },
  },
  "host.auth_rejected": {
    zh: "守护进程拒绝了认证。",
    en: "The daemon rejected authentication.",
    hint: {
      zh: "密码只保存在服务器的 secrets 文件里，不会回到浏览器或日志。请核对密码，或确认这个端点是否需要密码。",
      en: "The password is stored only in the server's secrets file and never returns to the browser or logs. Check the password, or confirm whether this endpoint needs one.",
    },
  },
  "host.daemon_capability": {
    zh: "守护进程缺少当前 SDK 需要的能力。",
    en: "The daemon lacks a capability required by the current SDK.",
    hint: {
      zh: "本应用按 {sdk} 的公开接口编写。请升级本机 Paseo 后再试。原始信息：{raw}",
      en: "This app targets the public API of {sdk}. Upgrade the local Paseo and try again. Original message: {raw}",
    },
  },
  "host.connect_timeout": {
    zh: "连接超时。",
    en: "Connection timed out.",
    hint: {
      zh: "端点没有在时限内完成握手。请确认地址、端口和 /ws 路径。超时不是取消，也不是任务完成。",
      en: "The endpoint did not complete the handshake in time. Check the address, port, and /ws path. A timeout is neither a cancellation nor completion.",
    },
  },
  "host.connect_failed": { zh: "连接失败。", en: "Connection failed." },
  "host.connect_failed_detail": { zh: "没有更多细节。请核对端点后重试。", en: "No further details. Check the endpoint and try again." },
  "host.schedule_unsupported": {
    zh: "该宿主机版本暂不支持定时任务或返回了不兼容的协议格式。",
    en: "This host version does not support schedules yet, or it returned an incompatible protocol format.",
    hint: {
      zh: "本应用按 {sdk} 校验 schedule 响应。守护进程返回了无法通过该协议的报文。原始信息：{raw}",
      en: "This app validates schedule responses against {sdk}. The daemon returned a message that does not pass that protocol. Original message: {raw}",
    },
  },
  "host.schedule_capability": {
    zh: "该宿主机版本暂不支持定时任务或该字段。",
    en: "This host version does not support schedules or this field yet.",
    hint: {
      zh: "本应用按 {sdk} 调用 schedule RPC。0.15.x 等旧守护进程可能没有这些接口或字段。原始信息：{raw}",
      en: "This app calls schedule RPC against {sdk}. Older daemons such as 0.15.x may not have these methods or fields. Original message: {raw}",
    },
  },
  "host.relay_key_missing": {
    zh: "这条中继连接没有配对钥匙。",
    en: "This relay connection has no pairing key.",
    hint: {
      zh: "重新粘贴那台设备的配对链接。钥匙保存在服务器的 secrets 文件中，常规列表与日志不会回显。",
      en: "Paste the pairing link from that device again. The key is stored in the server's secrets file and is not echoed in standard lists or logs.",
    },
  },
  "host.endpoint_changed": {
    zh: "Paseo 连接已变更，这次目录结果已丢弃。",
    en: "The Paseo connection changed, so this catalog result was discarded.",
    hint: { zh: "请对当前端点重新拉取。", en: "Fetch again for the current endpoint." },
  },
  "host.schedule_not_found": { zh: "定时任务不存在。", en: "Schedule not found." },
  "host.schedule_timeout": {
    zh: "请求超时，结果未知，请刷新确认后再操作，避免重复执行",
    en: "Request timed out; the result is unknown. Refresh and confirm before acting again to avoid duplicate execution.",
  },
  "host.schedule_operation_failed": { zh: "定时任务操作失败。", en: "The schedule operation failed." },
  "host.schedule_read_failed": { zh: "定时任务读取失败。", en: "The schedule could not be read." },
  "host.schedules_timeout": { zh: "读取定时任务超时，该宿主机未及时应答。", en: "Reading schedules timed out; this host did not answer in time." },
  "host.target_agent_check_failed": {
    zh: "核验目标 Agent 失败，未创建定时任务。",
    en: "The target Agent could not be checked, so no schedule was created.",
    hint: {
      zh: "目标 Agent 没有通过核验，定时任务没有创建。请确认会话后重试。",
      en: "The target Agent was not verified, so no schedule was created. Check the session and try again.",
    },
  },
  "host.target_agent_not_found": { zh: "该宿主机上不存在此 Agent，未创建定时任务。", en: "This host has no such Agent, so no schedule was created." },
  "host.target_agent_archived": { zh: "该 Agent 已归档，不能作为定时任务目标。", en: "This Agent is archived and cannot be a schedule target." },
  "host.target_agent_closed": { zh: "该 Agent 已关闭且不可续跑，不能作为定时任务目标。", en: "This Agent is closed and cannot be resumed, so it cannot be a schedule target." },
  "host.connection_changed": { zh: "Paseo 连接已变化，未创建定时任务。", en: "The Paseo connection changed, so no schedule was created." },
  "host.raw_detail": { zh: "{raw}", en: "{raw}" },
} as const satisfies ErrorCatalog;