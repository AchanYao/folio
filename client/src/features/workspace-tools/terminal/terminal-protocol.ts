import {
  WORKSPACE_TERMINAL_CLIENT_PASTE_CHUNK_BYTES,
  WORKSPACE_TERMINAL_CLIENT_PASTE_MAX_BYTES,
  WORKSPACE_TERMINAL_CLOSE_CODES,
  type WorkspaceTerminalServerFrame,
} from "@shared/dto/workspace-terminals";

const encoder = new TextEncoder();

export type PasteChunkResult =
  | { ok: true; chunks: string[] }
  | { ok: false; reason: "too_large"; totalBytes: number; maxBytes: number };

/**
 * v1.1 #1: Split input along Unicode code-point boundaries into <= 8 KiB UTF-8 chunks
 * (worst-case JSON escaping stays < 64 KiB maxPayload) and reject pastes > 1 MiB.
 */
export function splitInputIntoUtf8Chunks(
  text: string,
  maxChunkBytes = WORKSPACE_TERMINAL_CLIENT_PASTE_CHUNK_BYTES,
  maxTotalBytes = WORKSPACE_TERMINAL_CLIENT_PASTE_MAX_BYTES,
): PasteChunkResult {
  if (!text) return { ok: true, chunks: [] };
  const totalBytes = encoder.encode(text).byteLength;
  if (totalBytes > maxTotalBytes) {
    return { ok: false, reason: "too_large", totalBytes, maxBytes: maxTotalBytes };
  }
  if (totalBytes <= maxChunkBytes) {
    return { ok: true, chunks: [text] };
  }

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of text) {
    const chBytes = encoder.encode(ch).byteLength;
    if (currentBytes + chBytes > maxChunkBytes && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return { ok: true, chunks };
}

export function parseTerminalServerFrame(raw: string): WorkspaceTerminalServerFrame | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    switch (parsed.type) {
      case "ready":
        if (typeof parsed.terminalId === "string" && typeof parsed.stageRunId === "string") {
          return { type: "ready", terminalId: parsed.terminalId, stageRunId: parsed.stageRunId };
        }
        return null;
      case "replay_begin":
        return {
          type: "replay_begin",
          ...(typeof parsed.rows === "number" ? { rows: parsed.rows } : {}),
          ...(typeof parsed.cols === "number" ? { cols: parsed.cols } : {}),
          ...(typeof parsed.retainedHistoryLines === "number"
            ? { retainedHistoryLines: parsed.retainedHistoryLines }
            : {}),
        };
      case "replay_end":
        return { type: "replay_end" };
      case "exit":
        if (parsed.reason === "exited" || parsed.reason === "error") {
          return {
            type: "exit",
            reason: parsed.reason,
            ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
          };
        }
        return null;
      case "error":
        if (typeof parsed.code === "string" && typeof parsed.message === "string") {
          return { type: "error", code: parsed.code, message: parsed.message };
        }
        return null;
      case "pong":
        return { type: "pong" };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export type TerminalCloseReasonKind =
  | "normal"
  | "backpressure"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "exited"
  | "disconnected";

export function classifyTerminalCloseCode(code: number): TerminalCloseReasonKind {
  switch (code) {
    case WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL:
      return "normal";
    case WORKSPACE_TERMINAL_CLOSE_CODES.BACKPRESSURE:
      return "backpressure";
    case WORKSPACE_TERMINAL_CLOSE_CODES.UNAUTHORIZED:
      return "unauthorized";
    case WORKSPACE_TERMINAL_CLOSE_CODES.NOT_FOUND:
      return "not_found";
    case WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT:
      return "conflict";
    case WORKSPACE_TERMINAL_CLOSE_CODES.TERMINAL_EXITED:
      return "exited";
    default:
      return "disconnected";
  }
}

/**
 * Apply sticky mobile Ctrl modifier to a single ASCII character when armed.
 */
export function applyStickyCtrl(input: string): string | null {
  if (input.length !== 1) return null;
  const code = input.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) {
    // a-z -> 0x01-0x1a
    return String.fromCharCode(code - 0x60);
  }
  if (code >= 0x40 && code <= 0x5f) {
    // @ A-Z [ \ ] ^ _ -> 0x00-0x1f
    return String.fromCharCode(code - 0x40);
  }
  return null;
}
