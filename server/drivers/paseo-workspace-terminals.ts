import type {
  DriverTerminalExitEvent,
  DriverTerminalObservation,
  DriverWorkspaceTerminalContext,
  DriverWorkspaceTerminalsAdapter,
} from "../domain/ports/execution-driver.js";
import { commandFailureKind } from "../domain/ports/paseo-helpers.js";
import { HttpError, httpError } from "../errors.js";
import { withWorkspaceTimeout } from "../paseo/workspace-files-session.js";
import type { CapturedControlSession } from "../paseo/workspace-ops.js";
import {
  createWorkspaceTerminal,
  formatWorkspaceTerminalItem,
  isHostWorkspaceTerminalsSupported,
  killWorkspaceTerminal,
  listAuthoritativeTerminals,
  openWorkspaceTerminalObservation,
  sendWorkspaceTerminalInput,
} from "../paseo/workspace-terminal-session.js";
import { resolveAuthoritativeRoot, type PaseoWorkspaceRootDeps } from "./paseo-workspace-root.js";

const SUBSCRIBE_READY_TIMEOUT_MS = 15_000;
const SLOTS_EXHAUSTED_RE = /no terminal stream slots available/i;
const NOT_FOUND_RE = /not found|does not exist|unknown terminal/i;

export type PaseoWorkspaceTerminalsAdapterDeps = PaseoWorkspaceRootDeps;

const contextSessions = new WeakMap<DriverWorkspaceTerminalContext, CapturedControlSession>();

function requireSession(ctx: DriverWorkspaceTerminalContext): CapturedControlSession {
  const session = contextSessions.get(ctx);
  if (!session || !session.isValid()) {
    throw httpError(409, "not_live", "workspace.host_offline");
  }
  return session;
}

function buildWorkspaceKey(
  connectionId: string,
  endpointGeneration: number,
  workspaceId: string | null,
  root: string,
): string {
  return workspaceId
    ? `${connectionId}:${endpointGeneration}:ws:${workspaceId}`
    : `${connectionId}:${endpointGeneration}:cwd:${root}`;
}

export function paseoWorkspaceTerminalsAdapter(
  deps: PaseoWorkspaceTerminalsAdapterDeps,
): DriverWorkspaceTerminalsAdapter {
  return {
    async resolveContext(target): Promise<DriverWorkspaceTerminalContext> {
      const { session, root } = await resolveAuthoritativeRoot(deps, target);
      const ctx: DriverWorkspaceTerminalContext = {
        target,
        root,
        workspaceKey: buildWorkspaceKey(target.connectionId, target.endpointGeneration, target.workspaceId, root),
        supported: isHostWorkspaceTerminalsSupported(session),
        isValid: session.isValid,
        subscribeConnectionInvalidated: (listener) => {
          if (!session.access.subscribeConnectionStatus) return () => undefined;
          return session.access.subscribeConnectionStatus((status) => {
            if (status.status !== "connected") listener();
          });
        },
        redact: session.redact,
      };
      contextSessions.set(ctx, session);
      return ctx;
    },

    async list(ctx, isFolioOwned) {
      const session = requireSession(ctx);
      const entries = await listAuthoritativeTerminals(session, ctx.root, ctx.target.workspaceId);
      return entries.map((entry) =>
        formatWorkspaceTerminalItem(entry, ctx.root, session, isFolioOwned(entry.id)),
      );
    },

    async create(ctx, options) {
      const session = requireSession(ctx);
      const entry = await createWorkspaceTerminal(session, ctx.root, ctx.target.workspaceId, options?.size);
      return formatWorkspaceTerminalItem(entry, ctx.root, session, true);
    },

    async kill(ctx, terminalId) {
      const session = requireSession(ctx);
      await killWorkspaceTerminal(session, terminalId);
    },

    observe(ctx, terminalId, receive, options): DriverTerminalObservation {
      const session = requireSession(ctx);
      const rawObs = openWorkspaceTerminalObservation(
        session,
        terminalId,
        (event) => {
          if (event.type === "output") {
            receive({ type: "output", data: event.data });
          } else {
            receive({ type: "replay", replay: event.replay });
          }
        },
        options,
      );

      let exitEvent: DriverTerminalExitEvent | null = null;
      const exitListeners = new Set<(event: DriverTerminalExitEvent) => void>();
      const emitExit = (event: DriverTerminalExitEvent) => {
        if (exitEvent) return;
        exitEvent = event;
        for (const listener of exitListeners) {
          listener(event);
        }
      };

      // INV-8: Synchronously subscribe before awaiting ready so fast terminal_stream_exit is never missed.
      const unsubscribe = rawObs.subscribe({
        snapshot: () => undefined,
        update: (msg) => {
          if (msg.type !== "terminal_stream_exit") return;
          if (msg.payload.terminalId !== terminalId) return;
          const err = msg.payload.error?.trim();
          emitExit(err ? { reason: "error", message: session.redact(err) } : { reason: "exited" });
        },
        error: (err) => {
          const raw = err instanceof Error ? err.message || err.name : String(err ?? "stream_error");
          emitExit({ reason: "error", message: session.redact(raw) });
        },
      });

      let released = false;
      let releasePromise: Promise<void> | null = null;
      const release = () => {
        if (released) return releasePromise ?? Promise.resolve();
        released = true;
        unsubscribe();
        exitListeners.clear();
        releasePromise = rawObs.release().catch(() => undefined);
        return releasePromise;
      };

      const ready = withWorkspaceTimeout(
        rawObs.ready,
        SUBSCRIBE_READY_TIMEOUT_MS,
        "workspace_terminal_subscribe_timeout",
      ).then(
        (payload) => {
          if (!session.isValid()) {
            throw httpError(409, "not_live", "workspace.host_offline");
          }
          if (payload.error !== null && payload.error !== undefined) {
            const rawError = String(payload.error);
            if (SLOTS_EXHAUSTED_RE.test(rawError)) {
              throw httpError(409, "terminal_busy", "workspace_terminals.busy");
            }
            if (NOT_FOUND_RE.test(rawError)) {
              throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
            }
            throw httpError(502, "terminal_subscribe_failed", "workspace_terminals.list_failed", {
              detail: session.redact(rawError),
            });
          }
        },
        (error) => {
          if (error instanceof HttpError) throw error;
          const raw = error instanceof Error ? error.message || error.name : String(error ?? "error");
          if (SLOTS_EXHAUSTED_RE.test(raw)) {
            throw httpError(409, "terminal_busy", "workspace_terminals.busy");
          }
          if (!session.isValid() || commandFailureKind(error) === "not_sent") {
            throw httpError(409, "not_live", "workspace.host_offline");
          }
          if (NOT_FOUND_RE.test(raw)) {
            throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
          }
          throw httpError(502, "terminal_subscribe_failed", "workspace_terminals.list_failed", {
            detail: session.redact(raw),
          });
        },
      );
      // Prevent unhandled rejection if caller aborts/releases before awaiting ready.
      ready.catch(() => undefined);

      return {
        ready,
        onExit(listener) {
          if (exitEvent) {
            listener(exitEvent);
            return () => undefined;
          }
          exitListeners.add(listener);
          return () => {
            exitListeners.delete(listener);
          };
        },
        release,
      };
    },

    sendInput(ctx, terminalId, message) {
      const session = requireSession(ctx);
      sendWorkspaceTerminalInput(session, terminalId, message);
    },
  };
}
