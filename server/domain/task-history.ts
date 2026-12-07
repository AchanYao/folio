export const PROMPT_PREVIEW_UNITS = 200;
export const PROMPT_HISTORY_LIMIT = 20;

export type TextPreview = { text: string; truncated: boolean; length: number };

export type HistoryPage<T> = {
  page: T[];
  total: number;
  hasMore: boolean;
  nextBeforeId: string | null;
  missingCursor: boolean;
};

export function truncateUtf16(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = "";
  for (const char of value) {
    if (out.length + char.length > maxUnits) break;
    out += char;
  }
  return out;
}

export function previewText(value: string): TextPreview {
  const length = value.length;
  if (length <= PROMPT_PREVIEW_UNITS) return { text: value, truncated: false, length };
  return { text: `${truncateUtf16(value, PROMPT_PREVIEW_UNITS)}…`, truncated: true, length };
}

export function pageAscending<T extends { id: string }>(rows: T[], beforeId: string | undefined, limit: number): HistoryPage<T> {
  const total = rows.length;
  let eligible = rows;
  if (beforeId) {
    const index = rows.findIndex((row) => row.id === beforeId);
    if (index < 0) return { page: [], total, hasMore: false, nextBeforeId: null, missingCursor: true };
    eligible = rows.slice(0, index);
  }
  const hasMore = eligible.length > limit;
  const page = hasMore ? eligible.slice(eligible.length - limit) : eligible;
  const earliest = page[0];
  return {
    page,
    total,
    hasMore,
    nextBeforeId: hasMore && earliest ? earliest.id : null,
    missingCursor: false,
  };
}
