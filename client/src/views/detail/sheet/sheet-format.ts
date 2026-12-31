const JSON_ARRAY_PREFIX_RE = /^([^/\s]+)\/(\[[\s\S]*\])$/;
const JSON_ARRAY_ONLY_RE = /^(\[[\s\S]*\])$/;
const FOLIO_AGENT_TITLE_RE = /^\[[A-Za-z0-9_-]+\]\s*([^\n]+?)\s+-\s+.+$/;
const TOOL_PREFIX_RE = /^([A-Za-z0-9_.-]{1,32}):\s*([\s\S]*)$/;
const BARE_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const SUBSTANTIVE_MARKDOWN_RE = /(?:^|\n)\s*(?:#{1,6}\s|```|~~~|[-*+]\s|\d+\.\s|\|)/;

function parseStringArray(jsonText: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const parts = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
    return parts.length === parsed.length ? parts : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes provider strings containing raw JSON arrays (for example
 * `dsh/["viate","deepseek-v4.1-flash"]` -> `dsh · viate/deepseek-v4.1-flash`).
 */
export function formatProviderModelLabel(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  const prefixed = JSON_ARRAY_PREFIX_RE.exec(trimmed);
  if (prefixed) {
    const parts = parseStringArray(prefixed[2]!);
    if (parts) return `${prefixed[1]!} · ${parts.join("/")}`;
    return trimmed;
  }
  const bare = JSON_ARRAY_ONLY_RE.exec(trimmed);
  if (bare) {
    const parts = parseStringArray(bare[1]!);
    if (parts) return parts.join("/");
  }
  return trimmed;
}

/**
 * Removes redundant Folio-spawned `[taskId] <stage> - <taskTitle>` wrappers
 * inside the task's own sheet timeline while keeping custom session titles intact.
 */
export function formatSheetAgentTitle(rawTitle: string | null | undefined, stageName: string | null | undefined, fallback: string): string {
  const trimmed = rawTitle?.trim() ?? "";
  if (trimmed) {
    const match = FOLIO_AGENT_TITLE_RE.exec(trimmed);
    if (match?.[1]?.trim()) return match[1].trim();
    return trimmed;
  }
  const stage = stageName?.trim() ?? "";
  return stage || fallback;
}

/** Extracts an optional tool identifier and a normalized single-line summary. */
export function parseProcessStepText(text: string): { tool: string | null; summary: string } {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return { tool: null, summary: "" };
  const match = TOOL_PREFIX_RE.exec(normalized);
  if (match && !normalized.startsWith(`${match[1]}://`)) {
    return { tool: match[1]!, summary: match[2]!.trim() };
  }
  if (BARE_TOOL_NAME_RE.test(normalized)) {
    return { tool: normalized, summary: "" };
  }
  return { tool: null, summary: normalized };
}

/**
 * True when an assistant message is a short single-paragraph interim narration
 * (never a multi-paragraph conclusion or structured markdown reply).
 */
export function isInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 240) return false;
  if (trimmed.includes("\n\n") || trimmed.includes("\r\n\r\n")) return false;
  if (SUBSTANTIVE_MARKDOWN_RE.test(trimmed)) return false;
  return true;
}
