import { FOLIO_LANGUAGE_HEADER, type ErrorTranslationsDto, type LocalizedTextDto } from "@shared/dto/common";
import { display, message as localized, type DisplayText, type Language } from "./messages";

type ErrorBody = { error?: Partial<LocalizedTextDto> & { code?: string; translations?: ErrorTranslationsDto; details?: Record<string, unknown> } };

export class ApiError extends Error {
  status: number;
  code: string;
  hint?: string;
  displayText: DisplayText;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: DisplayText, hint?: string) {
    super(display(message, "zh-CN"));
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.displayText = typeof message === "string" && hint ? `${message} ${hint}` : message;
  }

  static fromResponse(status: number, data: ErrorBody, fallback: DisplayText) {
    const error = data.error;
    const copies = error?.translations;
    const result = new ApiError(status, error?.code ?? "error", copies?.["zh-CN"].message ?? error?.message ?? fallback, copies?.["zh-CN"].hint ?? error?.hint);
    result.details = error?.details;
    if (copies) {
      const full = (copy: LocalizedTextDto) => copy.hint ? `${copy.message} ${copy.hint}` : copy.message;
      result.displayText = { "zh-CN": full(copies["zh-CN"]), en: full(copies.en) };
    }
    return result;
  }
}

class DeskApi {
  csrf: string | null = null;
  language: Language = "zh-CN";
  onSessionExpired: (() => void) | null = null;

  headers(init?: HeadersInit): Headers {
    const headers = new Headers(init);
    headers.set(FOLIO_LANGUAGE_HEADER, this.language);
    return headers;
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const onExpired = this.onSessionExpired;
    const headers = this.headers(init.headers);
    if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (this.csrf && method !== "GET" && method !== "HEAD") headers.set("x-desk-csrf", this.csrf);
    const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
    const data = (await response.json().catch(() => ({}))) as T & ErrorBody;
    if (!response.ok) {
      const error = ApiError.fromResponse(response.status, data, localized("requestFailed"));
      if (error.status === 401 && error.code === "unauthorized") onExpired?.();
      throw error;
    }
    return data;
  }

  upload<T>(path: string, body: FormData, onProgress?: (ratio: number) => void): Promise<T> {
    const onExpired = this.onSessionExpired;
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", path);
      xhr.withCredentials = true;
      xhr.setRequestHeader(FOLIO_LANGUAGE_HEADER, this.language);
      if (this.csrf) xhr.setRequestHeader("x-desk-csrf", this.csrf);
      xhr.upload.onprogress = (event) => {
        if (!onProgress || !event.lengthComputable || event.total <= 0) return;
        onProgress(event.loaded / event.total);
      };
      xhr.onerror = () => reject(new ApiError(0, "network", localized("uploadDidNotComplete")));
      xhr.onload = () => {
        let data: T & ErrorBody;
        try {
          data = JSON.parse(xhr.responseText) as T & ErrorBody;
        } catch {
          data = {} as T & ErrorBody;
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          const error = ApiError.fromResponse(xhr.status, data, localized("uploadFailed"));
          if (error.status === 401 && error.code === "unauthorized") onExpired?.();
          reject(error);
          return;
        }
        resolve(data);
      };
      xhr.send(body);
    });
  }

  async requestText(path: string, init: RequestInit = {}): Promise<string> {
    const onExpired = this.onSessionExpired;
    const headers = this.headers(init.headers);
    if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) headers.set("content-type", "text/plain;charset=utf-8");
    const method = (init.method ?? "GET").toUpperCase();
    if (this.csrf && method !== "GET" && method !== "HEAD") headers.set("x-desk-csrf", this.csrf);
    const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
    const text = await response.text();
    if (!response.ok) {
      let data: ErrorBody;
      try { data = JSON.parse(text) as ErrorBody; } catch { data = {}; }
      const error = ApiError.fromResponse(response.status, data, localized("requestFailed"));
      if (error.status === 401 && error.code === "unauthorized") onExpired?.();
      throw error;
    }
    return text;
  }
}

export const api = new DeskApi();
