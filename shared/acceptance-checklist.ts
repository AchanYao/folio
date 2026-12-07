export type AcceptanceItem = { itemKey: string; index: number; text: string };

const LIST_PREFIX = /^(?:(?:[-*+•]|\d+[.)])(?:\s+|$)|\d+、\s*)(?:\[[ xX]\](?:\s+|$))?/u;

export function parseAcceptanceChecklist(source: string): AcceptanceItem[] {
  const items: AcceptanceItem[] = [];
  const occurrences = new Map<string, number>();
  const lines = source.split(/\r\n?|\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const prefix = LIST_PREFIX.test(trimmed);
    const text = prefix ? trimmed.replace(LIST_PREFIX, "").trim() : lines.length === 1 ? line : trimmed;
    if (!text.trim()) continue;
    const normalized = text.trim().replace(/\s+/gu, " ");
    // FNV-1a 64-bit over UTF-16 code units; synchronous and identical in browser and Node.
    let hash = 0xcbf29ce484222325n;
    for (let i = 0; i < normalized.length; i++) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(normalized.charCodeAt(i))) * 0x100000001b3n);
    }
    const key = hash.toString(16).padStart(16, "0");
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    items.push({ itemKey: occurrence === 1 ? key : `${key}#${occurrence}`, index: items.length + 1, text });
  }
  return items;
}

export function retainedAcceptanceKeys(before: string, after: string): Map<string, string> {
  const previous = parseAcceptanceChecklist(before);
  const next = parseAcceptanceChecklist(after);
  const left = previous.map(({ itemKey }) => itemKey.split("#", 1)[0]!);
  const right = next.map(({ itemKey }) => itemKey.split("#", 1)[0]!);
  const matches = new Map<string, string>();
  if (left.length === right.length && left.every((key, index) => key === right[index])) {
    for (const { itemKey } of previous) matches.set(itemKey, itemKey);
    return matches;
  }

  const leftCounts = new Map<string, number>();
  const rightCounts = new Map<string, number>();
  for (const key of left) leftCounts.set(key, (leftCounts.get(key) ?? 0) + 1);
  for (const key of right) rightCounts.set(key, (rightCounts.get(key) ?? 0) + 1);
  // Unique text identifies a row even if it moved. Ordinal keys alone cannot identify duplicates.
  for (const [key, count] of leftCounts) {
    if (count === 1 && rightCounts.get(key) === 1) matches.set(key, key);
  }
  if (![...leftCounts].some(([key, count]) => rightCounts.has(key) && (count > 1 || rightCounts.get(key)! > 1))) return matches;

  // A pair in an optimal ordered alignment has a fixed rank. Only a sole candidate
  // at that rank is forced; an arbitrary LCS tie could transfer a human's check.
  const width = right.length + 1;
  const suffix = new Uint16Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const cell = i * width + j;
      suffix[cell] = left[i] === right[j] ? 1 + suffix[cell + width + 1]!
        : Math.max(suffix[cell + width]!, suffix[cell + 1]!);
    }
  }
  const optimal = suffix[0]!;
  const pairs: Array<[number, number] | null | undefined> = Array(optimal);
  const prefix = new Uint16Array(width);
  for (let i = 0; i < left.length; i++) {
    let diagonal = 0;
    for (let j = 0; j < right.length; j++) {
      const above = prefix[j + 1]!;
      if (left[i] === right[j]) {
        if (diagonal + 1 + suffix[(i + 1) * width + j + 1]! === optimal) {
          pairs[diagonal] = pairs[diagonal] === undefined ? [i, j] : null;
        }
        prefix[j + 1] = diagonal + 1;
      } else prefix[j + 1] = Math.max(above, prefix[j]!);
      diagonal = above;
    }
  }
  for (const pair of pairs) {
    if (pair) matches.set(previous[pair[0]]!.itemKey, next[pair[1]]!.itemKey);
  }
  return matches;
}
