import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import type { DisplayText } from "./messages";
import { errorText } from "./labels";

export function useResource<T>(
  path: string,
  field: string,
  revision: number,
  onExpired: () => void,
  enabled = true,
  poll: boolean | number = true,
) {
  const [data, setData] = useState<T[]>([]);
  const [error, setError] = useState<DisplayText | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [retry, setRetry] = useState(0);
  const dataVersion = useRef(0);
  const settledLoadSeq = useRef(0);
  const loadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!enabled) {
      loadRef.current = async () => {};
      return;
    }
    const controller = new AbortController();
    const version = dataVersion.current;
    let started = 0;
    // Let a slow poll finish while newer polls run, but never apply it after a newer result.
    let settled = 0;
    const load = async () => {
      const ticket = ++started;
      try {
        const result = await api.request<Record<string, T[]>>(path, { signal: controller.signal });
        if (controller.signal.aborted || version !== dataVersion.current || ticket < settled) return;
        settled = ticket;
        settledLoadSeq.current += 1;
        const next = result[field];
        setData(Array.isArray(next) ? next : []);
        setLoaded(true);
        setError(null);
      } catch (err: unknown) {
        if (controller.signal.aborted || version !== dataVersion.current || ticket < settled) return;
        settled = ticket;
        if (err instanceof ApiError && err.status === 401) onExpired();
        else setError(errorText(err));
      }
    };
    loadRef.current = load;
    void load();
    return () => {
      controller.abort();
    };
  }, [path, field, revision, onExpired, enabled, retry]);

  const pollMs = typeof poll === "number" ? (poll > 0 ? poll : 0) : poll ? 5000 : 0;
  useEffect(() => {
    if (!enabled || pollMs <= 0) return;
    const timer = window.setInterval(() => {
      void loadRef.current();
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [enabled, pollMs]);

  return {
    data, error, loaded, retry: () => setRetry((value) => value + 1),
    getReadSeq: () => settledLoadSeq.current,
    applyMutation(update: (current: T[]) => T[]) {
      // Discard reads started before this mutation; the next load reconciles with the server.
      dataVersion.current += 1;
      setData((current) => update(Array.isArray(current) ? current : []));
      setRetry((value) => value + 1);
    },
  };
}
