import path from "node:path";
import type {
  WorkspaceTerminalItemDto,
  WorkspaceTerminalSizeDto,
} from "@shared/dto/workspace-terminals.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { HttpError, httpError } from "../errors.js";
import type {
  DaemonTerminalEntry,
  DaemonTerminalInputMessage,
  DaemonTerminalObservation,
  DaemonTerminalStreamEvent,
} from "./daemon-registry.js";
import { withWorkspaceTimeout } from "./workspace-files-session.js";
import type { CapturedControlSession } from "./workspace-ops.js";

const TERMINAL_RPC_TIMEOUT_MS = 15_000;
const NOT_FOUND_RE = /not found|does not exist|unknown terminal/i;

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? "error");
}

function normalizePathForContainment(raw: string): { kind: "win" | "posix"; value: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.replace(/\\/g, "/");
  if (/^[A-Za-z]:(?:\/|$)/.test(slash)) {
    const normalized = path.posix.normalize(slash).replace(/\/+$/, "");
    return { kind: "win", value: normalized.toLowerCase() };
  }
  if (slash.startsWith("/")) {
    const normalized = path.posix.normalize(slash).replace(/\/+$/, "") || "/";
    return { kind: "posix", value: normalized };
  }
  return null;
}

/**
 * Strict path-boundary containment check (prevents `/repo` from matching `/repo-2`).
 */
export function terminalPathBelongsToRoot(candidateCwd: string, authoritativeRoot: string): boolean {
  const candidate = normalizePathForContainment(candidateCwd);
  const root = normalizePathForContainment(authoritativeRoot);
  if (!candidate || !root || candidate.kind !== root.kind) return false;
  if (root.value === "/") return candidate.value.startsWith("/");
  return candidate.value === root.value || candidate.value.startsWith(`${root.value}/`);
}

function cwdDisplayOf(rawPath: string, redact: (text: string) => string): string {
  const redacted = redact(rawPath).trim();
  const cleaned = redacted.replace(/[\\/]+$/, "");
  const base = path.posix.basename(cleaned.replace(/\\/g, "/"));
  if (base && base !== "/" && !/^[A-Za-z]:$/.test(base)) return base;
  return redacted || ".";
}

function mapTerminalRpcError(
  session: CapturedControlSession,
  error: unknown,
  fallbackCode: "terminal_list_failed" | "terminal_create_failed" | "terminal_kill_failed",
  fallbackKey:
    | "workspace_terminals.list_failed"
    | "workspace_terminals.create_failed"
    | "workspace_terminals.kill_failed",
): never {
  if (error instanceof HttpError) throw error;
  const raw = errorMessageOf(error);
  if (!session.isValid() || commandFailureKind(error) === "not_sent") {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  if (NOT_FOUND_RE.test(raw)) {
    throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
  }
  throw httpError(502, fallbackCode, fallbackKey, { detail: session.redact(raw) });
}

export function isHostWorkspaceTerminalsSupported(session: CapturedControlSession): boolean {
  const features = session.access.getServerInfoFeatures();
  return (
    features.workspaceTerminals === true
    && typeof session.access.listTerminals === "function"
    && typeof session.access.createTerminal === "function"
    && typeof session.access.observeTerminal === "function"
    && typeof session.access.sendTerminalInput === "function"
    && typeof session.access.killTerminal === "function"
  );
}

/**
 * INV-6: Authoritative workspace terminal listing with dual-layer Folio-side filtering.
 * - With `workspaceId`: query by `{ workspaceId }`, then strictly filter `entry.workspaceId === workspaceId`.
 * - Without `workspaceId`: query by `root`, then strictly filter `entry.cwd` inside `root` on path boundaries.
 */
export async function listAuthoritativeTerminals(
  session: CapturedControlSession,
  root: string,
  workspaceId: string | null,
): Promise<DaemonTerminalEntry[]> {
  if (!session.isValid() || !session.access.listTerminals) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let payload;
  try {
    payload = await withWorkspaceTimeout(
      workspaceId
        ? session.access.listTerminals(undefined, undefined, { workspaceId })
        : session.access.listTerminals(root),
      TERMINAL_RPC_TIMEOUT_MS,
      "workspace_terminal_list_timeout",
    );
  } catch (error) {
    mapTerminalRpcError(session, error, "terminal_list_failed", "workspace_terminals.list_failed");
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  const entries = payload.terminals ?? [];
  if (workspaceId) {
    return entries.filter((entry) => entry.workspaceId === workspaceId);
  }
  return entries.filter((entry) => typeof entry.cwd === "string" && terminalPathBelongsToRoot(entry.cwd, root));
}

export async function createWorkspaceTerminal(
  session: CapturedControlSession,
  root: string,
  workspaceId: string | null,
  size?: WorkspaceTerminalSizeDto,
): Promise<DaemonTerminalEntry> {
  if (!session.isValid() || !session.access.createTerminal) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  if (!isHostWorkspaceTerminalsSupported(session)) {
    throw httpError(409, "terminal_unsupported", "workspace_terminals.unsupported");
  }
  let payload;
  try {
    payload = await withWorkspaceTimeout(
      session.access.createTerminal(root, undefined, undefined, {
        ...(workspaceId ? { workspaceId } : {}),
        ...(size ? { size: { rows: size.rows, cols: size.cols } } : {}),
      }),
      TERMINAL_RPC_TIMEOUT_MS,
      "workspace_terminal_create_timeout",
    );
  } catch (error) {
    mapTerminalRpcError(session, error, "terminal_create_failed", "workspace_terminals.create_failed");
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  if (payload.error || !payload.terminal) {
    const detail = session.redact(payload.error || "create_terminal_failed");
    throw httpError(502, "terminal_create_failed", "workspace_terminals.create_failed", { detail });
  }
  return payload.terminal;
}

export async function killWorkspaceTerminal(
  session: CapturedControlSession,
  terminalId: string,
): Promise<void> {
  if (!session.isValid() || !session.access.killTerminal) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  let payload;
  try {
    payload = await withWorkspaceTimeout(
      session.access.killTerminal(terminalId),
      TERMINAL_RPC_TIMEOUT_MS,
      "workspace_terminal_kill_timeout",
    );
  } catch (error) {
    mapTerminalRpcError(session, error, "terminal_kill_failed", "workspace_terminals.kill_failed");
  }
  if (!session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  if (!payload.success) {
    throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
  }
}

export function formatWorkspaceTerminalItem(
  entry: DaemonTerminalEntry,
  authoritativeRoot: string,
  session: CapturedControlSession,
  isFolioOwned: boolean,
): WorkspaceTerminalItemDto {
  const isScript = entry.isScript === true;
  const rawName = (entry.name || entry.id).trim();
  const rawTitle = entry.title?.trim() || null;
  const rawCwd = entry.cwd?.trim() || authoritativeRoot;
  return {
    id: entry.id,
    name: session.redact(rawName),
    title: rawTitle ? session.redact(rawTitle) : null,
    cwdDisplay: cwdDisplayOf(rawCwd, session.redact),
    workspaceId: entry.workspaceId ?? null,
    createdAt: entry.createdAt ?? null,
    isScript,
    origin: isScript ? "external" : isFolioOwned ? "folio" : "external",
  };
}

export function openWorkspaceTerminalObservation(
  session: CapturedControlSession,
  terminalId: string,
  receive: (event: DaemonTerminalStreamEvent) => void,
  options: { initialSize?: WorkspaceTerminalSizeDto; signal: AbortSignal },
): DaemonTerminalObservation {
  if (!session.isValid() || !session.access.observeTerminal) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  if (!isHostWorkspaceTerminalsSupported(session)) {
    throw httpError(409, "terminal_unsupported", "workspace_terminals.unsupported");
  }
  return session.access.observeTerminal(terminalId, receive, {
    restore: {
      mode: "full-snapshot",
      ...(options.initialSize ? { size: { rows: options.initialSize.rows, cols: options.initialSize.cols } } : {}),
    },
    signal: options.signal,
  });
}

export function sendWorkspaceTerminalInput(
  session: CapturedControlSession,
  terminalId: string,
  message: DaemonTerminalInputMessage,
): void {
  if (!session.isValid() || !session.access.sendTerminalInput) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  session.access.sendTerminalInput(terminalId, message);
}
