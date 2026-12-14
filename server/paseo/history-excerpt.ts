export type TimelineMessage = {
  role: "user" | "assistant";
  text: string;
  at: string | null;
};

export type TimelineExcerptLimits = {
  maxPages?: number;
  maxEntries?: number;
  maxCharsPerMessage?: number;
  maxTotalChars?: number;
};

type RawItem = { type?: string; text?: string; timestamp?: string | null };

/** Keep the newest user and assistant text that fits. Tool output and reasoning never enter. */
export function conversationMessages(entries: ReadonlyArray<{ item?: RawItem; timestamp?: string | null }>): TimelineMessage[] {
  const messages: TimelineMessage[] = [];
  for (const entry of entries) {
    const item = entry.item;
    if (item?.type !== "user_message" && item?.type !== "assistant_message") continue;
    if (typeof item.text !== "string" || item.text.trim() === "") continue;
    messages.push({
      role: item.type === "user_message" ? "user" : "assistant",
      text: item.text,
      at: typeof entry.timestamp === "string" ? entry.timestamp : null,
    });
  }
  return messages;
}

export function takeConversationExcerpt(
  chronological: readonly TimelineMessage[],
  limits: TimelineExcerptLimits = {},
): { entries: TimelineMessage[]; truncated: boolean } {
  const maxEntries = clamp(limits.maxEntries, 1, 80, 40);
  const maxChars = clamp(limits.maxCharsPerMessage, 1, 1200, 1200);
  const maxTotal = clamp(limits.maxTotalChars, 1, 12_000, 12_000);
  const kept: TimelineMessage[] = [];
  let total = 0;
  let truncated = false;
  for (let index = chronological.length - 1; index >= 0; index -= 1) {
    const message = chronological[index]!;
    if (kept.length >= maxEntries) {
      truncated = true;
      break;
    }
    let text = message.text;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    if (total + text.length > maxTotal) {
      truncated = true;
      break;
    }
    total += text.length;
    kept.push({ ...message, text });
  }
  if (kept.length < chronological.length) truncated = true;
  kept.reverse();
  return { entries: kept, truncated };
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
