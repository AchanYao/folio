import { messageCatalog } from "@/lib/message-entry";

const catalog = messageCatalog({
  voiceDictateStart: ["点击语音听写", "Start voice dictation"],
  voiceDictateInsecureTitle: ["当前为非安全 HTTP 地址，无法使用麦克风", "Microphone requires HTTPS or localhost"],
  voiceDictateInsecureNotice: [
    "当前为非安全 HTTP 地址，浏览器禁止访问麦克风；请改用 HTTPS 或本机 localhost 访问。",
    "Microphone access is blocked on insecure HTTP origins. Open Folio via HTTPS or localhost.",
  ],
  voiceDictateRequesting: ["正在请求麦克风权限…", "Requesting microphone access…"],
  voiceDictateRecordingHint: ["点击右侧插入光标处", "Click ✓ to insert at cursor"],
  voiceDictateNearLimit: ["即将达到单次上限，剩余 {0} 秒", "Approaching limit ({0}s left)"],
  voiceDictateTranscribing: ["正在转写语音…", "Transcribing speech…"],
  voiceDictateHostTranscribing: ["宿主机识别中", "Host transcribing"],
  voiceDictateInsert: ["插入", "Insert"],
  voiceDictateInsertAria: ["完成录音并插入光标处", "Finish recording and insert at cursor"],
  voiceDictateCancelAria: ["取消语音听写", "Cancel voice dictation"],
  voiceDictateRetry: ["重试", "Retry"],
  voiceDictateDismissAria: ["关闭提示", "Dismiss notice"],
  voiceDictateEmpty: ["未检测到有效语音，原有草稿未变动", "No speech detected; draft unchanged"],
  voiceDictateErrPermission: [
    "麦克风权限被拒绝，请在浏览器设置中允许后重试",
    "Microphone permission denied. Allow access in browser settings and retry.",
  ],
  voiceDictateErrNoDevice: [
    "未检测到可用麦克风设备，请连接后重试",
    "No microphone found. Connect a microphone and retry.",
  ],
  voiceDictateErrUnsupported: [
    "当前浏览器不支持网页录音采集",
    "Browser audio capture is unavailable.",
  ],
  voiceDictateErrDisconnected: [
    "宿主机连接已中断，在途听写已取消，请重连后重试",
    "Host connection was lost and dictation was canceled. Reconnect and retry.",
  ],
  voiceDictateErrBusy: [
    "当前已有进行中的听写会话，请稍后重试",
    "Another dictation session is active. Please retry shortly.",
  ],
  voiceDictateErrTimeout: [
    "等待宿主机语音转写响应超时，请重试",
    "Timed out waiting for host speech transcription. Please retry.",
  ],
  voiceDictateErrFailed: [
    "语音听写失败，请重试",
    "Voice dictation failed. Please retry.",
  ],
  voiceRealtimeOpenInPaseo: ["在 Paseo 中开启实时语音", "Open realtime voice in Paseo"],
  voiceRealtimeDesc: [
    "实时双工语音需在 Paseo 原生端直连，站内仅提供点击听写",
    "Realtime duplex voice connects directly in Paseo; Folio provides click-to-dictate.",
  ],
  voiceRealtimeOnlyPaseo: ["实时双工语音仅支持 Paseo 原生端", "Realtime voice requires Paseo app"],
  voiceRealtimeNoUrlDesc: [
    "当前主机未配置 Paseo 网页访问地址，无法直接跳转",
    "No Paseo web URL is configured for this host.",
  ],
  voiceReadOnlyModelSummary: ["Provider: {0} · Model: {1}", "Provider: {0} · Model: {1}"],
  voiceReadOnlyModelDetail: ["Effort: {0} · Mode: {1}", "Effort: {0} · Mode: {1}"],
});

declare module "@/lib/message-entry" {
  interface MessageCatalogRegistry {
    "voice": typeof catalog;
  }
}

export default catalog;
