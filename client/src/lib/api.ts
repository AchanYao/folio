export class ApiError extends Error {
  status: number;
  code: string;
  hint?: string;

  constructor(status: number, code: string, message: string, hint?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

type ErrorBody = { error?: { code?: string; message?: string; hint?: string } };

export class DeskApi {
  csrf: string | null = null;

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !(init.body instanceof FormData) && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (this.csrf && method !== "GET" && method !== "HEAD") headers.set("x-desk-csrf", this.csrf);
    const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
    const data = (await response.json().catch(() => ({}))) as T & ErrorBody;
    if (!response.ok) {
      const error = data.error;
      throw new ApiError(response.status, error?.code ?? "error", error?.message ?? "请求失败", error?.hint);
    }
    return data;
  }

  upload<T>(path: string, body: FormData, onProgress?: (ratio: number) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", path);
      xhr.withCredentials = true;
      if (this.csrf) xhr.setRequestHeader("x-desk-csrf", this.csrf);
      xhr.upload.onprogress = (event) => {
        if (!onProgress || !event.lengthComputable || event.total <= 0) return;
        onProgress(event.loaded / event.total);
      };
      xhr.onerror = () => reject(new ApiError(0, "network", "上传没有完成"));
      xhr.onload = () => {
        let data: T & ErrorBody;
        try {
          data = JSON.parse(xhr.responseText) as T & ErrorBody;
        } catch {
          data = {} as T & ErrorBody;
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          const error = data.error;
          reject(new ApiError(xhr.status, error?.code ?? "error", error?.message ?? "上传失败", error?.hint));
          return;
        }
        resolve(data);
      };
      xhr.send(body);
    });
  }
}

export const api = new DeskApi();
