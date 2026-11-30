import { useEffect, useState } from "react";
import { ApiError, api } from "./api";
import type { DisplayText } from "./messages";
import { errorText } from "./labels";

export function useResource<T>(
  path: string,
  field: string,
  revision: number,
  onExpired: () => void,
  enabled = true,
  poll = true,
) {
  const [data, setData] = useState<T[]>([]);
  const [error, setError] = useState<DisplayText | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let started = 0;
    // Let a slow poll finish while newer polls run, but never apply it after a newer result.
    let settled = 0;
    const load = async () => {
      const ticket = ++started;
      try {
        const result = await api.request<Record<string, T[]>>(path, { signal: controller.signal });
        if (controller.signal.aborted || ticket < settled) return;
        settled = ticket;
        setData(result[field]);
        setLoaded(true);
        setError(null);
      } catch (err: unknown) {
        if (controller.signal.aborted || ticket < settled) return;
        settled = ticket;
        if (err instanceof ApiError && err.status === 401) onExpired();
        else setError(errorText(err));
      }
    };
    void load();
    const timer = poll ? window.setInterval(load, 5000) : undefined;
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [path, field, revision, onExpired, enabled, poll, retry]);

  return { data, error, loaded, retry: () => setRetry((value) => value + 1) };
}
