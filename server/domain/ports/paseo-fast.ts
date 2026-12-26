import type { CandidateFast } from "./paseo.js";

const FAST_KEYS = ["fast_mode", "service_tier"] as const;
export type FastKey = typeof FAST_KEYS[number];

// A label records session ownership, not the setting or any host defaults.
export function managedFastLabel(provider: string, key: FastKey): string {
  const slash = provider.indexOf("/");
  const family = slash < 0 ? provider : provider.slice(0, slash);
  return `folio.fast.${encodeURIComponent(family)}.${key}`;
}

export function ownsFast(provider: string, labels: Record<string, string> | null | undefined, key?: FastKey): boolean {
  return key ? labels?.[managedFastLabel(provider, key)] === "1" : FAST_KEYS.some((item) => labels?.[managedFastLabel(provider, item)] === "1");
}

export function candidateFastSettings(fast: boolean | undefined, note: (body: string) => void): CandidateFast {
  if (fast === undefined) return {};
  return { fast, onFastUnavailable: (reason) => note(reason === "unsupported"
    ? "未应用 Fast：执行宿主机未为选中的模型提供 Fast 控件。"
    : "未应用 Fast：无法确认执行宿主机上选中模型的 Fast 控件。") };
}
