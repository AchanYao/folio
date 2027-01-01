import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket as WsSocket, WebSocketServer } from "ws";
import {
  WORKSPACE_TERMINAL_CLOSE_CODES,
  WORKSPACE_TERMINAL_MAX_COLS,
  WORKSPACE_TERMINAL_MAX_INPUT_BYTES,
  WORKSPACE_TERMINAL_MAX_ROWS,
  WORKSPACE_TERMINAL_MIN_COLS,
  WORKSPACE_TERMINAL_MIN_ROWS,
  WORKSPACE_TERMINAL_WS_MAX_PAYLOAD_BYTES,
  type WorkspaceTerminalServerFrame,
} from "@shared/dto/workspace-terminals.js";
import { newId } from "../../crypto.js";
import type { DriverTerminalObservation } from "../../domain/ports/execution-driver.js";
import { HttpError } from "../../errors.js";
import { isAcceptedRequestHost } from "../../url.js";
import { assertStrictRequestOrigin, COOKIE, type FolioAppOptions } from "./context.js";
import { resolveWorkspaceTerminalTarget } from "./workspace-terminals.js";
import type { WorkspaceTerminalManager } from "./workspace-terminal-manager.js";

const TERMINAL_WS_PATH_RE = /^\/api\/tasks\/([^/]+)\/workspace\/terminals\/([^/]+)\/ws$/;

const HTTP_STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

export type WorkspaceTerminalUpgradeOptions = {
  allowUnhandledUpgrade?: boolean;
  isReady?: () => boolean;
};

export type WorkspaceTerminalUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options?: WorkspaceTerminalUpgradeOptions,
) => Promise<void>;

function rejectUpgrade(socket: Duplex, status: number): void {
  if (socket.destroyed) return;
  try {
    if (socket.writable) {
      const reason = HTTP_STATUS_TEXT[status] ?? "Error";
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch {
    /* ignore broken pipe */
  }
  try {
    socket.destroy();
  } catch {
    /* ignore destroy failure */
  }
}

function readCookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const rawVal = part.slice(eq + 1).trim();
    if (!rawVal) return null;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}

function parseClientFrame(rawText: string):
  | { ok: true; frame: { type: "ping" } }
  | { ok: true; frame: { type: "input"; data: string } }
  | { ok: true; frame: { type: "resize"; cols: number; rows: number; intent?: "claim" | "update" } }
  | { ok: false; code: string; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: "invalid_json", message: "Invalid JSON frame." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "invalid_frame", message: "Terminal frame must be an object." };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type === "ping") {
    return { ok: true, frame: { type: "ping" } };
  }
  if (obj.type === "input") {
    if (typeof obj.data !== "string" || obj.data.length === 0) {
      return { ok: false, code: "invalid_input", message: "Input data must be a non-empty string." };
    }
    if (Buffer.byteLength(obj.data, "utf8") > WORKSPACE_TERMINAL_MAX_INPUT_BYTES) {
      return { ok: false, code: "input_too_large", message: "Input frame exceeds 32 KiB UTF-8 limit." };
    }
    return { ok: true, frame: { type: "input", data: obj.data } };
  }
  if (obj.type === "resize") {
    const cols = obj.cols;
    const rows = obj.rows;
    const intent = obj.intent;
    if (
      typeof cols !== "number"
      || typeof rows !== "number"
      || !Number.isInteger(cols)
      || !Number.isInteger(rows)
      || cols < WORKSPACE_TERMINAL_MIN_COLS
      || cols > WORKSPACE_TERMINAL_MAX_COLS
      || rows < WORKSPACE_TERMINAL_MIN_ROWS
      || rows > WORKSPACE_TERMINAL_MAX_ROWS
    ) {
      return { ok: false, code: "invalid_size", message: "Invalid terminal dimensions." };
    }
    if (intent !== undefined && intent !== "claim" && intent !== "update") {
      return { ok: false, code: "invalid_resize_intent", message: "Invalid resize intent." };
    }
    return {
      ok: true,
      frame: {
        type: "resize",
        cols,
        rows,
        ...(intent ? { intent } : {}),
      },
    };
  }
  return { ok: false, code: "unknown_frame_type", message: "Unsupported terminal frame type." };
}

function httpErrorStatusForUpgrade(error: unknown): number {
  if (error instanceof HttpError) {
    if (error.status in HTTP_STATUS_TEXT) return error.status;
    return 409;
  }
  return 503;
}

export function createWorkspaceTerminalUpgradeHandler(
  opts: Pick<FolioAppOptions, "store" | "bridge" | "engine" | "demo" | "allowedHosts">,
  manager: WorkspaceTerminalManager,
): WorkspaceTerminalUpgradeHandler {
  // v1.1 #2: Explicit perMessageDeflate: false + maxPayload 64 KiB.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WORKSPACE_TERMINAL_WS_MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
  });

  return async function handleWorkspaceTerminalUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    upgradeOptions?: WorkspaceTerminalUpgradeOptions,
  ): Promise<void> {
    const allowUnhandled = upgradeOptions?.allowUnhandledUpgrade === true;
    const isReady = upgradeOptions?.isReady;

    // 1. Parse URL & exact path match (synchronous — never touch non-matching paths in dev mode for Vite HMR).
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      if (allowUnhandled) return;
      rejectUpgrade(socket, 400);
      return;
    }

    const match = TERMINAL_WS_PATH_RE.exec(parsedUrl.pathname);
    if (!match) {
      if (allowUnhandled) return;
      rejectUpgrade(socket, 404);
      return;
    }

    let taskId: string;
    let terminalId: string;
    try {
      taskId = decodeURIComponent(match[1] ?? "").trim();
      terminalId = decodeURIComponent(match[2] ?? "").trim();
    } catch {
      rejectUpgrade(socket, 400);
      return;
    }
    if (!taskId || !terminalId) {
      rejectUpgrade(socket, 400);
      return;
    }

    // 2. Ready & closed gate.
    if (manager.isClosed() || (isReady && !isReady())) {
      rejectUpgrade(socket, 503);
      return;
    }

    // 3. Method gate.
    if ((req.method ?? "").toUpperCase() !== "GET") {
      rejectUpgrade(socket, 405);
      return;
    }

    // 4. Host allowlist gate.
    const hostHeader = req.headers.host;
    if (!hostHeader || !isAcceptedRequestHost(hostHeader, opts.allowedHosts)) {
      rejectUpgrade(socket, 403);
      return;
    }

    // 5. Demo mode hard block.
    if (opts.demo) {
      rejectUpgrade(socket, 403);
      return;
    }

    // 6. Strict non-empty same-origin Origin gate.
    try {
      assertStrictRequestOrigin({
        origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
        hostHeader,
        requestUrl: `http://${hostHeader}${req.url ?? "/"}`,
        allowedHosts: opts.allowedHosts,
      });
    } catch {
      rejectUpgrade(socket, 403);
      return;
    }

    // 7. Cookie session gate.
    const sessionId = readCookieValue(req.headers.cookie, COOKIE);
    if (!sessionId) {
      rejectUpgrade(socket, 401);
      return;
    }
    const session = opts.store.auth.getSession(sessionId);
    if (!session || Date.parse(session.expires_at) < manager.now()) {
      rejectUpgrade(socket, 401);
      return;
    }

    // 8. Synchronous atomic one-shot Ticket consumption (BEFORE any await!).
    const rawTicket = parsedUrl.searchParams.get("ticket");
    const ticket = manager.consumeTicket(rawTicket, {
      sessionId: session.id,
      taskId,
      terminalId,
    });
    if (!ticket) {
      rejectUpgrade(socket, 401);
      return;
    }

    // 9. Connection concurrency limits (per-session <= 8, global <= 32).
    if (!manager.canAcceptConnection(session.id)) {
      rejectUpgrade(socket, 429);
      return;
    }

    // 10. Register pending socket (v1.1 #3) so shutdown destroys in-flight pre-upgrade sockets.
    manager.registerPendingSocket(socket);
    const onPendingClose = () => manager.unregisterPendingSocket(socket);
    socket.once("close", onPendingClose);

    try {
      // 11. Re-verify authoritative target, host support, binding match, and IDOR ownership.
      let resolved;
      try {
        resolved = resolveWorkspaceTerminalTarget(opts, taskId, ticket.stageRunId);
      } catch (error) {
        rejectUpgrade(socket, httpErrorStatusForUpgrade(error));
        return;
      }

      let ctx;
      try {
        ctx = await resolved.adapter.resolveContext(resolved.target);
      } catch (error) {
        rejectUpgrade(socket, httpErrorStatusForUpgrade(error));
        return;
      }

      if (
        !ctx.supported
        || resolved.target.stageRunId !== ticket.stageRunId
        || resolved.target.connectionId !== ticket.connectionId
        || resolved.target.endpointGeneration !== ticket.endpointGeneration
        || resolved.target.workspaceId !== ticket.workspaceId
        || ctx.root !== ticket.authoritativeRoot
      ) {
        rejectUpgrade(socket, 409);
        return;
      }

      let items;
      try {
        items = await resolved.adapter.list(ctx, () => false);
      } catch (error) {
        rejectUpgrade(socket, httpErrorStatusForUpgrade(error));
        return;
      }
      if (!items.some((item) => item.id === terminalId)) {
        rejectUpgrade(socket, 404);
        return;
      }

      if (manager.beforeUpgradeRecheck) {
        await manager.beforeUpgradeRecheck();
      }

      // 12. Second post-await gate (INV-4 #9 + v1.1 #3): prevent logout / run-drift / shutdown races.
      if (socket.destroyed || !socket.writable) return;
      if (manager.isClosed() || (isReady && !isReady())) {
        rejectUpgrade(socket, 503);
        return;
      }
      const freshSession = opts.store.auth.getSession(session.id);
      if (!freshSession || Date.parse(freshSession.expires_at) < manager.now()) {
        rejectUpgrade(socket, 401);
        return;
      }
      if (!ctx.isValid()) {
        rejectUpgrade(socket, 409);
        return;
      }
      try {
        const rechecked = resolveWorkspaceTerminalTarget(opts, taskId, ticket.stageRunId);
        if (
          rechecked.target.stageRunId !== ticket.stageRunId
          || rechecked.target.connectionId !== ticket.connectionId
          || rechecked.target.endpointGeneration !== ticket.endpointGeneration
          || rechecked.target.workspaceId !== ticket.workspaceId
        ) {
          rejectUpgrade(socket, 409);
          return;
        }
      } catch (error) {
        rejectUpgrade(socket, httpErrorStatusForUpgrade(error));
        return;
      }
      if (!manager.canAcceptConnection(session.id)) {
        rejectUpgrade(socket, 429);
        return;
      }

      // Detach pending socket right before handing off to ws.
      socket.off("close", onPendingClose);
      manager.unregisterPendingSocket(socket);

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (manager.isClosed() || (isReady && !isReady())) {
          ws.close(WORKSPACE_TERMINAL_CLOSE_CODES.GOING_AWAY, "server_shutdown");
          return;
        }

        const connId = newId("wst");
        const abortController = new AbortController();
        let observation: DriverTerminalObservation | null = null;
        let stopExitListener: (() => void) | null = null;
        let stopConnStatus: (() => void) | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
        let alive = true;
        let tornDown = false;
        let teardownPromise: Promise<void> | null = null;

        const sendJson = (frame: WorkspaceTerminalServerFrame) => {
          if (tornDown || ws.readyState !== WsSocket.OPEN) return;
          try {
            ws.send(JSON.stringify(frame));
          } catch {
            /* ignore send race during close */
          }
        };

        const sendBinaryWithBackpressure = (chunk: Uint8Array) => {
          if (tornDown || ws.readyState !== WsSocket.OPEN) return;
          if (ws.bufferedAmount > manager.backpressureLimitBytes) {
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.BACKPRESSURE, "backpressure_exceeded");
            return;
          }
          try {
            ws.send(chunk, { binary: true });
          } catch {
            /* ignore send race during close */
          }
        };

        const teardown = (closeCode: number | null, reason?: string): Promise<void> => {
          if (tornDown) return teardownPromise ?? Promise.resolve();
          tornDown = true;
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          stopExitListener?.();
          stopExitListener = null;
          stopConnStatus?.();
          stopConnStatus = null;
          manager.unregisterActiveConnection(connId);
          abortController.abort();
          if (closeCode !== null && (ws.readyState === WsSocket.OPEN || ws.readyState === WsSocket.CONNECTING)) {
            try {
              ws.close(closeCode, reason);
            } catch {
              try {
                ws.terminate();
              } catch {
                /* ignore */
              }
            }
          }
          teardownPromise = observation ? observation.release().catch(() => undefined) : Promise.resolve();
          return teardownPromise;
        };

        manager.registerActiveConnection({
          id: connId,
          sessionId: session.id,
          taskId,
          stageRunId: ticket.stageRunId,
          connectionId: ticket.connectionId,
          endpointGeneration: ticket.endpointGeneration,
          workspaceId: ticket.workspaceId,
          terminalId,
          close: (code, reason) => teardown(code, reason),
        });

        ws.on("close", () => {
          void teardown(null);
        });
        ws.on("error", () => {
          void teardown(null);
        });
        ws.on("pong", () => {
          alive = true;
        });

        ws.on("message", (data, isBinary) => {
          alive = true;
          if (tornDown) return;
          if (isBinary) {
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.UNSUPPORTED_DATA, "binary_input_not_allowed");
            return;
          }
          const text = typeof data === "string"
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data).toString("utf8")
              : Buffer.from(data as ArrayBuffer).toString("utf8");
          const parsed = parseClientFrame(text);
          if (!parsed.ok) {
            sendJson({ type: "error", code: parsed.code, message: parsed.message });
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.POLICY_VIOLATION, parsed.code);
            return;
          }
          if (parsed.frame.type === "ping") {
            sendJson({ type: "pong" });
            return;
          }
          try {
            // Never log terminal input/output payloads (INV-5).
            resolved.adapter.sendInput(ctx, terminalId, parsed.frame);
          } catch (error) {
            const code = error instanceof HttpError ? error.code : "not_live";
            sendJson({ type: "error", code, message: "Host connection lost." });
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, code);
          }
        });

        stopConnStatus = ctx.subscribeConnectionInvalidated(() => {
          void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "host_disconnected");
        });

        // INV-8 + v1.1 #4: Forward receive events immediately in arrival order (replay can precede `ready`).
        try {
          observation = resolved.adapter.observe(
            ctx,
            terminalId,
            (event) => {
              if (tornDown) return;
              if (event.type === "output") {
                sendBinaryWithBackpressure(event.data);
                return;
              }
              if (event.replay.type === "begin") {
                sendJson({
                  type: "replay_begin",
                  ...(event.replay.rows !== undefined ? { rows: event.replay.rows } : {}),
                  ...(event.replay.cols !== undefined ? { cols: event.replay.cols } : {}),
                  ...(event.replay.retainedHistoryLines !== undefined
                    ? { retainedHistoryLines: event.replay.retainedHistoryLines }
                    : {}),
                });
                return;
              }
              if (event.replay.type === "data") {
                sendBinaryWithBackpressure(event.replay.data);
                return;
              }
              if (event.replay.type === "end") {
                sendJson({ type: "replay_end" });
              }
            },
            {
              initialSize: ticket.initialSize,
              signal: abortController.signal,
            },
          );
        } catch (error) {
          const code = error instanceof HttpError ? error.code : "terminal_subscribe_failed";
          sendJson({ type: "error", code, message: "Failed to observe terminal." });
          void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, code);
          return;
        }

        stopExitListener = observation.onExit((exit) => {
          sendJson({
            type: "exit",
            reason: exit.reason,
            ...(exit.message ? { message: exit.message } : {}),
          });
          void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.TERMINAL_EXITED, exit.reason);
        });

        // INV-5 + v1.1 #5: Heartbeat ping/pong + periodic session/expiry & workspace eligibility recheck.
        heartbeatTimer = setInterval(() => {
          if (tornDown) return;
          if (!alive) {
            try {
              ws.terminate();
            } catch {
              /* ignore */
            }
            void teardown(null);
            return;
          }
          const activeSession = opts.store.auth.getSession(session.id);
          if (!activeSession || Date.parse(activeSession.expires_at) < manager.now()) {
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.UNAUTHORIZED, "session_expired");
            return;
          }
          if (!ctx.isValid()) {
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "host_disconnected");
            return;
          }
          try {
            const checked = resolveWorkspaceTerminalTarget(opts, taskId, ticket.stageRunId);
            if (
              checked.target.stageRunId !== ticket.stageRunId
              || checked.target.connectionId !== ticket.connectionId
              || checked.target.endpointGeneration !== ticket.endpointGeneration
              || checked.target.workspaceId !== ticket.workspaceId
            ) {
              void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "workspace_changed");
              return;
            }
          } catch {
            void teardown(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT, "workspace_unavailable");
            return;
          }
          alive = false;
          try {
            ws.ping();
          } catch {
            void teardown(null);
          }
        }, manager.heartbeatIntervalMs);
        heartbeatTimer.unref?.();

        void observation.ready.then(
          () => {
            if (tornDown) return;
            sendJson({ type: "ready", terminalId, stageRunId: ticket.stageRunId });
          },
          (error: unknown) => {
            if (tornDown) return;
            const code = error instanceof HttpError ? error.code : "terminal_subscribe_failed";
            const closeCode =
              code === "terminal_not_found"
                ? WORKSPACE_TERMINAL_CLOSE_CODES.NOT_FOUND
                : WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT;
            const message = error instanceof HttpError ? ctx.redact(error.message) : "Failed to subscribe to terminal.";
            sendJson({ type: "error", code, message });
            void teardown(closeCode, code);
          },
        );
      });
    } finally {
      socket.off("close", onPendingClose);
      manager.unregisterPendingSocket(socket);
    }
  };
}
