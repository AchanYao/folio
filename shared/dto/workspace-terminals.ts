export const MAX_WORKSPACE_TERMINALS = 6;
export const WORKSPACE_TERMINAL_MIN_COLS = 20;
export const WORKSPACE_TERMINAL_MAX_COLS = 500;
export const WORKSPACE_TERMINAL_MIN_ROWS = 5;
export const WORKSPACE_TERMINAL_MAX_ROWS = 200;
export const WORKSPACE_TERMINAL_MAX_INPUT_BYTES = 32 * 1024;
export const WORKSPACE_TERMINAL_CLIENT_PASTE_CHUNK_BYTES = 8 * 1024;
export const WORKSPACE_TERMINAL_CLIENT_PASTE_MAX_BYTES = 1024 * 1024;
export const WORKSPACE_TERMINAL_WS_MAX_PAYLOAD_BYTES = 64 * 1024;
export const WORKSPACE_TERMINAL_TICKET_TTL_MS = 30_000;

export const WORKSPACE_TERMINAL_CLOSE_CODES = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  UNSUPPORTED_DATA: 1003,
  POLICY_VIOLATION: 1008,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  NOT_FOUND: 4404,
  BACKPRESSURE: 4408,
  CONFLICT: 4409,
  TERMINAL_EXITED: 4410,
} as const;

export type WorkspaceTerminalOrigin = "folio" | "external";

export type WorkspaceTerminalSizeDto = {
  cols: number;
  rows: number;
};

export type WorkspaceTerminalItemDto = {
  id: string;
  name: string;
  title: string | null;
  cwdDisplay: string;
  workspaceId: string | null;
  createdAt: string | null;
  isScript: boolean;
  origin: WorkspaceTerminalOrigin;
};

export type WorkspaceTerminalListResponseDto =
  | {
      supported: true;
      unsupportedReason: null;
      maxTerminals: number;
      stageRunId: string;
      workspaceId: string | null;
      terminals: WorkspaceTerminalItemDto[];
    }
  | {
      supported: false;
      unsupportedReason: "host_unsupported";
      maxTerminals: number;
      stageRunId: string;
      workspaceId: string | null;
      terminals: [];
    };

export type WorkspaceTerminalCreateRequestDto = {
  expectedRunId: string;
  cols?: number;
  rows?: number;
};

export type WorkspaceTerminalCreateResponseDto = {
  stageRunId: string;
  terminal: WorkspaceTerminalItemDto;
};

export type WorkspaceTerminalDeleteResponseDto = {
  ok: true;
  terminalId: string;
};

export type WorkspaceTerminalTicketRequestDto = {
  expectedRunId: string;
  cols?: number;
  rows?: number;
};

export type WorkspaceTerminalTicketResponseDto = {
  ticket: string;
  expiresAt: string;
  stageRunId: string;
  terminalId: string;
};

export type WorkspaceTerminalResizeIntent = "claim" | "update";

export type WorkspaceTerminalClientFrame =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number; intent?: WorkspaceTerminalResizeIntent }
  | { type: "ping" };

export type WorkspaceTerminalServerFrame =
  | { type: "ready"; terminalId: string; stageRunId: string }
  | { type: "replay_begin"; rows?: number; cols?: number; retainedHistoryLines?: number }
  | { type: "replay_end" }
  | { type: "exit"; reason: "exited" | "error"; message?: string }
  | { type: "error"; code: string; message: string }
  | { type: "pong" };
