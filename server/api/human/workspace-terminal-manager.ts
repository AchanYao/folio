import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  MAX_WORKSPACE_TERMINALS,
  WORKSPACE_TERMINAL_CLOSE_CODES,
  WORKSPACE_TERMINAL_TICKET_TTL_MS,
  type WorkspaceTerminalSizeDto,
} from "@shared/dto/workspace-terminals.js";
import { httpError } from "../../errors.js";

const MAX_GLOBAL_TICKETS = 256;
const MAX_SESSION_TICKETS = 16;
const MAX_SESSION_CONNECTIONS = 8;
const MAX_GLOBAL_CONNECTIONS = 32;
const MAX_FOLIO_OWNED_TERMINALS = 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_BACKPRESSURE_LIMIT_BYTES = 8 * 1024 * 1024;

export type WorkspaceTerminalTicketRecord = {
  sessionId: string;
  taskId: string;
  stageRunId: string;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string | null;
  authoritativeRoot: string;
  terminalId: string;
  initialSize?: WorkspaceTerminalSizeDto;
  expiresAt: number;
};

export type ActiveWorkspaceTerminalConnection = {
  id: string;
  sessionId: string;
  taskId: string;
  stageRunId: string;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string | null;
  terminalId: string;
  close: (code: number, reason?: string) => Promise<void>;
};

export type WorkspaceTerminalManagerOptions = {
  ticketTtlMs?: number;
  heartbeatIntervalMs?: number;
  backpressureLimitBytes?: number;
  now?: () => number;
  beforeUpgradeRecheck?: () => Promise<void> | void;
};

function ticketDigest(rawTicket: string): string {
  return createHash("sha256").update(rawTicket).digest("hex");
}

function ownedKey(connectionId: string, endpointGeneration: number, terminalId: string): string {
  return `${connectionId}:${endpointGeneration}:${terminalId}`;
}

/**
 * Single in-memory owner of Folio workspace terminal runtime state:
 * - One-shot WS tickets (hashed keys, TTL <= 30s, global & per-session bounds, sync atomic consume)
 * - Active WS bridges & pending upgrade sockets (for fail-closed shutdown & live invalidation)
 * - Per-workspace in-flight create counters (prevents concurrent double-click from exceeding 6)
 * - Bounded Folio-created terminal set (FIFO 1024, fail-safe external classification on restart)
 */
export class WorkspaceTerminalManager {
  private readonly tickets = new Map<string, WorkspaceTerminalTicketRecord>();
  private readonly activeConnections = new Map<string, ActiveWorkspaceTerminalConnection>();
  private readonly pendingSockets = new Set<Duplex>();
  private readonly inflightCreates = new Map<string, number>();
  private readonly folioOwned = new Map<string, string>();
  private readonly cleanupHooks = new Set<() => void>();
  private closed = false;

  readonly ticketTtlMs: number;
  readonly heartbeatIntervalMs: number;
  readonly backpressureLimitBytes: number;
  readonly now: () => number;
  readonly beforeUpgradeRecheck?: () => Promise<void> | void;

  constructor(options: WorkspaceTerminalManagerOptions = {}) {
    this.ticketTtlMs = options.ticketTtlMs ?? WORKSPACE_TERMINAL_TICKET_TTL_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.backpressureLimitBytes = options.backpressureLimitBytes ?? DEFAULT_BACKPRESSURE_LIMIT_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.beforeUpgradeRecheck = options.beforeUpgradeRecheck;
  }

  isClosed(): boolean {
    return this.closed;
  }

  addCleanupHook(dispose: () => void): void {
    this.cleanupHooks.add(dispose);
  }

  private pruneExpiredTickets(nowMs = this.now()): void {
    for (const [digest, record] of this.tickets) {
      if (record.expiresAt < nowMs) {
        this.tickets.delete(digest);
      }
    }
  }

  issueTicket(input: Omit<WorkspaceTerminalTicketRecord, "expiresAt">): { ticket: string; expiresAt: string } {
    if (this.closed) {
      throw httpError(503, "service_unavailable", "http.internal");
    }
    const nowMs = this.now();
    this.pruneExpiredTickets(nowMs);

    // Per-session cap (16): evict oldest unconsumed ticket for this session so rapid tab switches never self-block.
    const sessionDigests: string[] = [];
    for (const [digest, record] of this.tickets) {
      if (record.sessionId === input.sessionId) sessionDigests.push(digest);
    }
    while (sessionDigests.length >= MAX_SESSION_TICKETS) {
      const oldest = sessionDigests.shift();
      if (oldest) this.tickets.delete(oldest);
    }

    if (this.tickets.size >= MAX_GLOBAL_TICKETS) {
      throw httpError(429, "too_many_tickets", "workspace_terminals.too_many_tickets");
    }

    const rawTicket = randomBytes(32).toString("base64url");
    const expiresAtMs = nowMs + this.ticketTtlMs;
    this.tickets.set(ticketDigest(rawTicket), {
      ...input,
      expiresAt: expiresAtMs,
    });
    return { ticket: rawTicket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /**
   * Synchronous atomic one-shot consumption (INV-3). Must be invoked before any await on upgrade.
   */
  consumeTicket(
    rawTicket: string | null | undefined,
    expected: { sessionId: string; taskId: string; terminalId: string },
  ): WorkspaceTerminalTicketRecord | null {
    if (!rawTicket) return null;
    const digest = ticketDigest(rawTicket);
    const record = this.tickets.get(digest);
    if (!record) return null;
    // Always delete on first touch to prevent replay or probing.
    this.tickets.delete(digest);
    if (this.now() > record.expiresAt) return null;
    if (
      record.sessionId !== expected.sessionId
      || record.taskId !== expected.taskId
      || record.terminalId !== expected.terminalId
    ) {
      return null;
    }
    return record;
  }

  canAcceptConnection(sessionId: string): boolean {
    if (this.closed) return false;
    if (this.activeConnections.size >= MAX_GLOBAL_CONNECTIONS) return false;
    let sessionCount = 0;
    for (const conn of this.activeConnections.values()) {
      if (conn.sessionId === sessionId) sessionCount += 1;
    }
    return sessionCount < MAX_SESSION_CONNECTIONS;
  }

  registerPendingSocket(socket: Duplex): void {
    this.pendingSockets.add(socket);
  }

  unregisterPendingSocket(socket: Duplex): void {
    this.pendingSockets.delete(socket);
  }

  registerActiveConnection(conn: ActiveWorkspaceTerminalConnection): void {
    this.activeConnections.set(conn.id, conn);
  }

  unregisterActiveConnection(id: string): void {
    this.activeConnections.delete(id);
  }

  activeConnectionCount(): number {
    return this.activeConnections.size;
  }

  reserveCreateSlot(workspaceKey: string, existingCount: number, maxTerminals = MAX_WORKSPACE_TERMINALS): () => void {
    const inflight = this.inflightCreates.get(workspaceKey) ?? 0;
    if (existingCount + inflight >= maxTerminals) {
      throw httpError(409, "terminal_limit_reached", "workspace_terminals.limit_reached", { max: maxTerminals });
    }
    this.inflightCreates.set(workspaceKey, inflight + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.inflightCreates.get(workspaceKey) ?? 0;
      if (current <= 1) this.inflightCreates.delete(workspaceKey);
      else this.inflightCreates.set(workspaceKey, current - 1);
    };
  }

  markFolioOwned(connectionId: string, endpointGeneration: number, terminalId: string, workspaceKey: string): void {
    const key = ownedKey(connectionId, endpointGeneration, terminalId);
    if (this.folioOwned.has(key)) {
      this.folioOwned.delete(key);
    } else if (this.folioOwned.size >= MAX_FOLIO_OWNED_TERMINALS) {
      const oldest = this.folioOwned.keys().next().value;
      if (oldest !== undefined) this.folioOwned.delete(oldest);
    }
    this.folioOwned.set(key, workspaceKey);
  }

  unmarkFolioOwned(connectionId: string, endpointGeneration: number, terminalId: string): void {
    this.folioOwned.delete(ownedKey(connectionId, endpointGeneration, terminalId));
  }

  isFolioOwned(connectionId: string, endpointGeneration: number, terminalId: string): boolean {
    return this.folioOwned.has(ownedKey(connectionId, endpointGeneration, terminalId));
  }

  reconcileWorkspaceFolioOwned(
    connectionId: string,
    endpointGeneration: number,
    workspaceKey: string,
    presentTerminalIds: ReadonlySet<string>,
  ): void {
    const prefix = `${connectionId}:${endpointGeneration}:`;
    for (const [key, storedWorkspaceKey] of this.folioOwned) {
      if (storedWorkspaceKey !== workspaceKey) continue;
      if (!key.startsWith(prefix)) continue;
      const terminalId = key.slice(prefix.length);
      if (!presentTerminalIds.has(terminalId)) {
        this.folioOwned.delete(key);
      }
    }
  }

  async invalidateSession(sessionId: string): Promise<void> {
    for (const [digest, record] of this.tickets) {
      if (record.sessionId === sessionId) this.tickets.delete(digest);
    }
    const targets = [...this.activeConnections.values()].filter((conn) => conn.sessionId === sessionId);
    await Promise.allSettled(targets.map((conn) => conn.close(WORKSPACE_TERMINAL_CLOSE_CODES.UNAUTHORIZED, "session_ended")));
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    for (const [digest, record] of this.tickets) {
      if (record.connectionId === connectionId) this.tickets.delete(digest);
    }
    const prefix = `${connectionId}:`;
    for (const key of [...this.folioOwned.keys()]) {
      if (key.startsWith(prefix)) this.folioOwned.delete(key);
    }
    const targets = [...this.activeConnections.values()].filter((conn) => conn.connectionId === connectionId);
    await Promise.allSettled(targets.map((conn) => conn.close(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "host_disconnected")));
  }

  async invalidateTerminal(connectionId: string, endpointGeneration: number, terminalId: string): Promise<void> {
    this.unmarkFolioOwned(connectionId, endpointGeneration, terminalId);
    for (const [digest, record] of this.tickets) {
      if (
        record.connectionId === connectionId
        && record.endpointGeneration === endpointGeneration
        && record.terminalId === terminalId
      ) {
        this.tickets.delete(digest);
      }
    }
    const targets = [...this.activeConnections.values()].filter(
      (conn) =>
        conn.connectionId === connectionId
        && conn.endpointGeneration === endpointGeneration
        && conn.terminalId === terminalId,
    );
    await Promise.allSettled(targets.map((conn) => conn.close(WORKSPACE_TERMINAL_CLOSE_CODES.NOT_FOUND, "terminal_killed")));
  }

  async invalidateTaskRunDrift(taskId: string, currentRunId: string | null): Promise<void> {
    for (const [digest, record] of this.tickets) {
      if (record.taskId === taskId && record.stageRunId !== currentRunId) {
        this.tickets.delete(digest);
      }
    }
    const targets = [...this.activeConnections.values()].filter(
      (conn) => conn.taskId === taskId && conn.stageRunId !== currentRunId,
    );
    await Promise.allSettled(targets.map((conn) => conn.close(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "run_changed")));
  }

  /**
   * v1.1 #3: Fail-closed upgrade shutdown. Sets `closed`, closes all active WS with 1001 & releases
   * Paseo observations, and destroys every pending pre-upgrade socket so `server.close()` never hangs.
   */
  async closeUpgrades(): Promise<void> {
    this.closed = true;
    this.tickets.clear();
    const pending = [...this.pendingSockets];
    this.pendingSockets.clear();
    for (const socket of pending) {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        /* socket already closed */
      }
    }
    const active = [...this.activeConnections.values()];
    await Promise.allSettled(active.map((conn) => conn.close(WORKSPACE_TERMINAL_CLOSE_CODES.GOING_AWAY, "server_shutdown")));
  }

  async close(): Promise<void> {
    for (const dispose of this.cleanupHooks) {
      try {
        dispose();
      } catch {
        /* ignore cleanup error */
      }
    }
    this.cleanupHooks.clear();
    await this.closeUpgrades();
  }
}
