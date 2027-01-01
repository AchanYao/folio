import type { ErrorCatalog } from "./types.js";

/** Click-to-dictate speech transcription errors. */
export const dictationErrors = {
  "dictation.unsupported_format": {
    zh: "不支持的听写音频格式，仅支持 16kHz 单声道 16-bit PCM。",
    en: "Unsupported dictation audio format; only 16kHz mono 16-bit PCM is accepted.",
  },
  "dictation.invalid_audio": {
    zh: "听写音频分片格式无效，请重新开始录音。",
    en: "Invalid dictation audio chunk payload. Please try recording again.",
  },
  "dictation.no_audio": {
    zh: "未收到有效音频数据，请重新录音。",
    en: "No audio chunks were received. Please record again.",
  },
  "dictation.not_found": {
    zh: "听写会话不存在或已失效，请重新开始录音。",
    en: "Dictation session not found or no longer belongs to this session. Please start again.",
  },
  "dictation.unsupported": {
    zh: "当前宿主机未启用语音听写能力。",
    en: "Voice dictation is not enabled on this host.",
  },
  "dictation.not_active": {
    zh: "听写会话已结束或正在转写中。",
    en: "This dictation session is already finishing or closed.",
  },
  "dictation.seq_mismatch": {
    zh: "听写音频分片顺序不一致，请重试。",
    en: "Dictation audio chunk sequence mismatch. Please retry.",
  },
  "dictation.chunk_in_flight": {
    zh: "上一个音频分片仍在确认中，请稍候重试。",
    en: "A previous audio chunk is still awaiting acknowledgment.",
  },
  "dictation.chunk_too_large": {
    zh: "单次音频分片体积超过上限。",
    en: "Dictation audio chunk exceeds the maximum allowed size.",
  },
  "dictation.duration_exceeded": {
    zh: "单次听写已达到最大录制时长上限。",
    en: "Dictation exceeded the maximum recording duration.",
  },
  "dictation.busy": {
    zh: "当前已有进行中的听写会话或并发已达上限，请稍后再试。",
    en: "Another dictation session is already active or the concurrency limit was reached.",
  },
  "dictation.host_disconnected": {
    zh: "宿主机连接已中断，在途听写已取消，请重连后重试。",
    en: "Host connection was lost and the in-flight dictation was canceled. Reconnect and try again.",
  },
  "dictation.stream_error": {
    zh: "宿主机语音转写失败，请重试。",
    en: "Host speech transcription failed. Please try again.",
  },
  "dictation.timeout": {
    zh: "等待宿主机语音转写响应超时，请重试。",
    en: "Timed out waiting for host speech transcription. Please try again.",
  },
} as const satisfies ErrorCatalog;
