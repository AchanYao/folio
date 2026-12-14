export function truncateUtf16(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = "";
  for (const char of value) {
    if (out.length + char.length > maxUnits) break;
    out += char;
  }
  return out;
}
