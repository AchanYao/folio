/** Deterministic JSON for request identities: sorted object keys and unchanged array order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const pairs: string[] = [];
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${pairs.join(",")}}`;
}
