import type { Hono } from "hono";
import {
  MAX_WORKSPACE_TERMINALS,
  WORKSPACE_TERMINAL_MAX_COLS,
  WORKSPACE_TERMINAL_MAX_ROWS,
  WORKSPACE_TERMINAL_MIN_COLS,
  WORKSPACE_TERMINAL_MIN_ROWS,
  type WorkspaceTerminalCreateResponseDto,
  type WorkspaceTerminalDeleteResponseDto,
  type WorkspaceTerminalListResponseDto,
  type WorkspaceTerminalSizeDto,
  type WorkspaceTerminalTicketResponseDto,
} from "@shared/dto/workspace-terminals.js";
import type {
  DriverWorkspaceTarget,
  DriverWorkspaceTerminalsAdapter,
} from "../../domain/ports/execution-driver.js";
import { httpError } from "../../errors.js";
import { resolveEligibleWorkspaceRun } from "../../paseo/current-workspace.js";
import {
  readStrictBody,
  requireHuman,
  requireStrictHumanSession,
  requireTask,
  type AppEnv,
  type FolioAppOptions,
} from "./context.js";
import type { WorkspaceTerminalManager } from "./workspace-terminal-manager.js";

export type WorkspaceTerminalsApiOptions = Pick<FolioAppOptions, "store" | "bridge" | "engine" | "demo">;

export function resolveWorkspaceTerminalTarget(
  opts: WorkspaceTerminalsApiOptions,
  taskId: string,
  expectedRunId: string | null,
): { adapter: DriverWorkspaceTerminalsAdapter; target: DriverWorkspaceTarget } {
  const task = requireTask(opts.store, taskId);

  // Check driver capability before eligibility so Webhook runs consistently return 400 unsupported_driver_capability.
  const currentRun = task.current_run_id ? opts.store.runs.getStageRun(task.current_run_id) : null;
  if (currentRun) {
    const driver = opts.engine.driver(currentRun.driver_type ?? "paseo");
    if (!driver.capabilities.terminal || !driver.terminals) {
      throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    }
    if (currentRun.connection_id) {
      const conn = opts.store.connections.getConnection(currentRun.connection_id);
      if (conn && conn.driver_type !== "paseo") {
        throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
      }
    }
  }

  if (expectedRunId !== null && expectedRunId !== task.current_run_id) {
    throw httpError(409, "stale_run", "workspace_tools.stale_run");
  }

  const eligible = resolveEligibleWorkspaceRun({ task, store: opts.store, bridge: opts.bridge });
  if (!eligible || opts.engine.hasPendingAgentArchive(eligible.run.id)) {
    throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
  }

  const driver = opts.engine.driver(eligible.run.driver_type ?? "paseo");
  if (!driver.capabilities.terminal || !driver.terminals || eligible.connection.driver_type !== "paseo") {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }

  return {
    adapter: driver.terminals,
    target: {
      taskId: task.id,
      stageRunId: eligible.run.id,
      taskStageId: eligible.run.task_stage_id,
      connectionId: eligible.connection.id,
      connectionName: eligible.connection.name,
      endpointGeneration: eligible.endpointGeneration,
      workspaceId: eligible.workspaceId,
      paseoAgentId: eligible.run.paseo_agent_id!,
      runCwd: eligible.run.cwd,
      workspaceCreatedByFolio: eligible.run.workspace_created_by_folio,
    },
  };
}

function optionalQueryRunId(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function requireExpectedRunId(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw httpError(400, "expected_run_required", "task.expected_run_required");
  }
  return raw.trim();
}

function parseOptionalTerminalSize(body: Record<string, unknown>): WorkspaceTerminalSizeDto | undefined {
  const hasCols = body.cols !== undefined;
  const hasRows = body.rows !== undefined;
  if (!hasCols && !hasRows) return undefined;
  if (!hasCols || !hasRows) {
    throw httpError(400, "invalid_size", "workspace_terminals.invalid_size");
  }
  const cols = body.cols;
  const rows = body.rows;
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
    throw httpError(400, "invalid_size", "workspace_terminals.invalid_size");
  }
  return { cols, rows };
}

function requireTerminalId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    throw httpError(400, "bad_field", "field.required", { label: "terminalId" });
  }
  return trimmed;
}

export function mountHumanWorkspaceTerminalsApi(
  app: Hono<AppEnv>,
  opts: WorkspaceTerminalsApiOptions,
  manager: WorkspaceTerminalManager,
): void {
  app.get("/api/tasks/:id/workspace/terminals", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    if (opts.demo) {
      throw httpError(403, "demo_readonly", "workspace_terminals.demo_readonly");
    }
    const { adapter, target } = resolveWorkspaceTerminalTarget(
      opts,
      c.req.param("id"),
      optionalQueryRunId(c.req.query("runId")),
    );
    const ctx = await adapter.resolveContext(target);
    if (!ctx.supported) {
      const response: WorkspaceTerminalListResponseDto = {
        supported: false,
        unsupportedReason: "host_unsupported",
        maxTerminals: MAX_WORKSPACE_TERMINALS,
        stageRunId: target.stageRunId,
        workspaceId: target.workspaceId,
        terminals: [],
      };
      return c.json(response, 200);
    }
    const terminals = await adapter.list(ctx, (terminalId) =>
      manager.isFolioOwned(target.connectionId, target.endpointGeneration, terminalId),
    );
    manager.reconcileWorkspaceFolioOwned(
      target.connectionId,
      target.endpointGeneration,
      ctx.workspaceKey,
      new Set(terminals.map((item) => item.id)),
    );
    const response: WorkspaceTerminalListResponseDto = {
      supported: true,
      unsupportedReason: null,
      maxTerminals: MAX_WORKSPACE_TERMINALS,
      stageRunId: target.stageRunId,
      workspaceId: target.workspaceId,
      terminals,
    };
    return c.json(response, 200);
  });

  app.post("/api/tasks/:id/workspace/terminals", async (c) => {
    requireStrictHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    if (opts.demo) {
      throw httpError(403, "demo_readonly", "workspace_terminals.demo_readonly");
    }
    const body = await readStrictBody(c);
    const expectedRunId = requireExpectedRunId(body.expectedRunId);
    const size = parseOptionalTerminalSize(body);
    const { adapter, target } = resolveWorkspaceTerminalTarget(opts, c.req.param("id"), expectedRunId);
    const ctx = await adapter.resolveContext(target);
    if (!ctx.supported) {
      throw httpError(409, "terminal_unsupported", "workspace_terminals.unsupported");
    }
    const existing = await adapter.list(ctx, () => false);
    const releaseSlot = manager.reserveCreateSlot(ctx.workspaceKey, existing.length, MAX_WORKSPACE_TERMINALS);
    try {
      const terminal = await adapter.create(ctx, { size });
      manager.markFolioOwned(target.connectionId, target.endpointGeneration, terminal.id, ctx.workspaceKey);
      const response: WorkspaceTerminalCreateResponseDto = {
        stageRunId: target.stageRunId,
        terminal,
      };
      return c.json(response, 201);
    } finally {
      releaseSlot();
    }
  });

  app.delete("/api/tasks/:id/workspace/terminals/:terminalId", async (c) => {
    requireStrictHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    if (opts.demo) {
      throw httpError(403, "demo_readonly", "workspace_terminals.demo_readonly");
    }
    const expectedRunId = requireExpectedRunId(c.req.query("expectedRunId"));
    const terminalId = requireTerminalId(c.req.param("terminalId"));
    const { adapter, target } = resolveWorkspaceTerminalTarget(opts, c.req.param("id"), expectedRunId);
    const ctx = await adapter.resolveContext(target);
    if (!ctx.supported) {
      throw httpError(409, "terminal_unsupported", "workspace_terminals.unsupported");
    }
    // INV-6: Strictly verify ownership in authoritative workspace before kill (prevent IDOR).
    const existing = await adapter.list(ctx, () => false);
    if (!existing.some((item) => item.id === terminalId)) {
      throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
    }
    await adapter.kill(ctx, terminalId);
    await manager.invalidateTerminal(target.connectionId, target.endpointGeneration, terminalId);
    const response: WorkspaceTerminalDeleteResponseDto = { ok: true, terminalId };
    return c.json(response, 200);
  });

  app.post("/api/tasks/:id/workspace/terminals/:terminalId/ticket", async (c) => {
    const human = requireStrictHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    if (opts.demo) {
      throw httpError(403, "demo_readonly", "workspace_terminals.demo_readonly");
    }
    const body = await readStrictBody(c);
    const expectedRunId = requireExpectedRunId(body.expectedRunId);
    const size = parseOptionalTerminalSize(body);
    const terminalId = requireTerminalId(c.req.param("terminalId"));
    const { adapter, target } = resolveWorkspaceTerminalTarget(opts, c.req.param("id"), expectedRunId);
    const ctx = await adapter.resolveContext(target);
    if (!ctx.supported) {
      throw httpError(409, "terminal_unsupported", "workspace_terminals.unsupported");
    }
    // INV-6: Strictly verify ownership in authoritative workspace before issuing ticket.
    const existing = await adapter.list(ctx, () => false);
    if (!existing.some((item) => item.id === terminalId)) {
      throw httpError(404, "terminal_not_found", "workspace_terminals.not_found");
    }
    const issued = manager.issueTicket({
      sessionId: human.sessionId,
      taskId: target.taskId,
      stageRunId: target.stageRunId,
      connectionId: target.connectionId,
      endpointGeneration: target.endpointGeneration,
      workspaceId: target.workspaceId,
      authoritativeRoot: ctx.root,
      terminalId,
      ...(size ? { initialSize: size } : {}),
    });
    const response: WorkspaceTerminalTicketResponseDto = {
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      stageRunId: target.stageRunId,
      terminalId,
    };
    return c.json(response, 201);
  });
}
