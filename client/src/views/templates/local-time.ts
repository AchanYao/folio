import type { LocalTimeIssue } from "./types";

export function localDateTimeToIso(value: string): { ok: true; iso: string } | { ok: false; error: LocalTimeIssue; choices?: Array<{ offset: string; iso: string }> } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?/.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) return { ok: false, error: "templateInvalidLocalTime" };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const fraction = match[7] ?? "";
  const ms = fraction ? Number(fraction.padEnd(3, "0")) : 0;
  const anchor = new Date(year, month - 1, day, hour, minute, second, ms);
  if (Number.isNaN(anchor.getTime())) return { ok: false, error: "templateInvalidLocalTime" };
  const seen = new Set<string>();
  const zoneOffsets = new Set<number>();
  for (let delta = -180; delta <= 180; delta += 15) {
    zoneOffsets.add(new Date(anchor.getTime() + delta * 60 * 1000).getTimezoneOffset());
  }
  const found: Array<{ at: number; iso: string; offset: string }> = [];
  for (const tzOffset of zoneOffsets) {
    if (!Number.isFinite(tzOffset)) continue;
    const at = Date.UTC(year, month - 1, day, hour, minute, second, ms) + tzOffset * 60 * 1000;
    const date = new Date(at);
    if (date.getTimezoneOffset() !== tzOffset) continue;
    if (
      date.getFullYear() !== year
      || date.getMonth() !== month - 1
      || date.getDate() !== day
      || date.getHours() !== hour
      || date.getMinutes() !== minute
      || date.getSeconds() !== second
      || date.getMilliseconds() !== ms
    ) continue;
    const offset = formatOffset(date);
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${String(second).padStart(2, "0")}${ms ? `.${String(ms).padStart(3, "0")}` : ""}${offset}`;
    if (seen.has(iso)) continue;
    seen.add(iso);
    found.push({ at, iso, offset });
  }
  found.sort((left, right) => left.at - right.at || left.offset.localeCompare(right.offset));
  const only = found[0];
  if (!only) return { ok: false, error: "templateLocalTimeGap" };
  if (found.length === 1) return { ok: true, iso: only.iso };
  return {
    ok: false,
    error: "templateLocalTimeOverlap",
    choices: found.map((item) => ({ offset: item.offset, iso: item.iso })),
  };
}

function formatOffset(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (item: number) => String(item).padStart(2, "0");
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
