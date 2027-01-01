import {
  DICTATION_AUDIO_FORMAT,
  type DictationCancelResponseDto,
  type DictationChunkResponseDto,
  type DictationFinishResponseDto,
  type DictationStartResponseDto,
} from "@shared/dto/workspace-controls";
import { api } from "@/lib/api";

export function startDictationApi(
  connectionId: string,
  format: string = DICTATION_AUDIO_FORMAT,
): Promise<DictationStartResponseDto> {
  return api.request<DictationStartResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/dictation/start`,
    {
      method: "POST",
      body: JSON.stringify({ format }),
    },
  );
}

export function sendDictationChunkApi(
  connectionId: string,
  dictationId: string,
  payload: { seq: number; audio: string; format: string },
): Promise<DictationChunkResponseDto> {
  return api.request<DictationChunkResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/dictation/${encodeURIComponent(dictationId)}/chunks`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export function finishDictationApi(
  connectionId: string,
  dictationId: string,
  finalSeq: number,
): Promise<DictationFinishResponseDto> {
  return api.request<DictationFinishResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/dictation/${encodeURIComponent(dictationId)}/finish`,
    {
      method: "POST",
      body: JSON.stringify({ finalSeq }),
    },
  );
}

export function cancelDictationApi(
  connectionId: string,
  dictationId: string,
): Promise<DictationCancelResponseDto> {
  return api.request<DictationCancelResponseDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/dictation/${encodeURIComponent(dictationId)}/cancel`,
    {
      method: "POST",
      body: JSON.stringify({}),
    },
  );
}

export function cancelDictationKeepalive(connectionId: string, dictationId: string): void {
  if (typeof fetch !== "function") return;
  const headers = api.headers({ "content-type": "application/json" });
  if (api.csrf) headers.set("x-desk-csrf", api.csrf);
  const url = `/api/connections/${encodeURIComponent(connectionId)}/dictation/${encodeURIComponent(dictationId)}/cancel`;
  void fetch(url, {
    method: "POST",
    headers,
    body: "{}",
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => undefined);
}
