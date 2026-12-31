import type { Hono } from "hono";
import type { WorkspaceToolsDiffMode } from "@shared/dto/workspace-tools.js";
import { validateWorkspaceRelativePath } from "@shared/workspace-paths.js";
import type { DriverWorkspaceFilesAdapter, DriverWorkspaceTarget } from "../../domain/ports/execution-driver.js";
import { httpError } from "../../errors.js";
import { resolveEligibleWorkspaceRun } from "../../paseo/current-workspace.js";
import {
  parseBooleanQuery,
  readStrictBody,
  requireHuman,
  requireTask,
  type AppEnv,
  type FolioAppOptions,
} from "./context.js";

type WorkspaceToolsApiOptions = Pick<FolioAppOptions, "store" | "bridge" | "engine" | "demo">;

function resolveWorkspaceToolsContext(
  opts: WorkspaceToolsApiOptions,
  taskId: string,
  expectedRunId: string | null,
): { adapter: DriverWorkspaceFilesAdapter; target: DriverWorkspaceTarget } {
  const task = requireTask(opts.store, taskId);

  // Check driver capability before eligibility so Webhook runs consistently return 400 unsupported_driver_capability.
  const currentRun = task.current_run_id ? opts.store.runs.getStageRun(task.current_run_id) : null;
  if (currentRun) {
    const driver = opts.engine.driver(currentRun.driver_type ?? "paseo");
    if (!driver.capabilities.workspaceFiles || !driver.workspace) {
      throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    }
    if (currentRun.connection_id) {
      const conn = opts.store.connections.getConnection(currentRun.connection_id);
      if (conn && conn.driver_type !== "paseo") {
        throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
      }
    }
  }

  // A3: Reject stale runId / expectedRunId with 409 stale_run.
  if (expectedRunId !== null && expectedRunId !== task.current_run_id) {
    throw httpError(409, "stale_run", "workspace_tools.stale_run");
  }

  // A2: Single eligibility gate shared with CurrentWorkspaceDto, plus pending agent archive guard.
  const eligible = resolveEligibleWorkspaceRun({ task, store: opts.store, bridge: opts.bridge });
  if (!eligible || opts.engine.hasPendingAgentArchive(eligible.run.id)) {
    throw httpError(409, "workspace_unavailable", "workspace_tools.unavailable");
  }

  const driver = opts.engine.driver(eligible.run.driver_type ?? "paseo");
  if (!driver.capabilities.workspaceFiles || !driver.workspace || eligible.connection.driver_type !== "paseo") {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }

  return {
    adapter: driver.workspace,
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

function requireSafePath(raw: unknown, allowRoot: boolean): string {
  const checked = validateWorkspaceRelativePath(raw, { allowRoot });
  if (!checked.ok) {
    throw httpError(400, "bad_path", "workspace_tools.bad_path");
  }
  return checked.path;
}

function parseDiffMode(raw: string | undefined): WorkspaceToolsDiffMode {
  if (raw === undefined || raw === "") return "uncommitted";
  if (raw === "uncommitted" || raw === "base" || raw === "all") return raw;
  throw httpError(400, "bad_field", "workspace_tools.diff_mode_invalid");
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "bad_field", "field.required", { label });
  }
  return value.trim();
}

export function mountHumanWorkspaceToolsApi(app: Hono<AppEnv>, opts: WorkspaceToolsApiOptions): void {
  app.get("/api/tasks/:id/workspace/status", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const { adapter, target } = resolveWorkspaceToolsContext(
      opts,
      c.req.param("id"),
      optionalQueryRunId(c.req.query("runId")),
    );
    const status = await adapter.getStatus(target);
    return c.json(status, 200);
  });

  app.get("/api/tasks/:id/workspace/tree", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const rawPath = c.req.query("path") ?? ".";
    const safePath = requireSafePath(rawPath, true);
    const showIgnored = parseBooleanQuery(c.req.query("showIgnored"), "showIgnored") ?? false;
    const { adapter, target } = resolveWorkspaceToolsContext(
      opts,
      c.req.param("id"),
      optionalQueryRunId(c.req.query("runId")),
    );
    const tree = await adapter.listTree(target, { path: safePath, showIgnored });
    return c.json(tree, 200);
  });

  app.get("/api/tasks/:id/workspace/file", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const rawPath = c.req.query("path");
    const safePath = requireSafePath(rawPath, false);
    const { adapter, target } = resolveWorkspaceToolsContext(
      opts,
      c.req.param("id"),
      optionalQueryRunId(c.req.query("runId")),
    );
    const file = await adapter.readFile(target, { path: safePath, demo: opts.demo });
    return c.json(file, 200);
  });

  app.put("/api/tasks/:id/workspace/file", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    if (opts.demo) {
      throw httpError(403, "demo_readonly", "workspace_tools.demo_readonly");
    }
    const body = await readStrictBody(c);
    // A3: expectedRunId is mandatory on PUT.
    if (typeof body.expectedRunId !== "string" || !body.expectedRunId.trim()) {
      throw httpError(400, "expected_run_required", "task.expected_run_required");
    }
    const expectedRunId = body.expectedRunId.trim();
    const safePath = requireSafePath(body.path, false);
    if (typeof body.content !== "string") {
      throw httpError(400, "bad_field", "field.must_be_text", { label: "content" });
    }
    const expectedModifiedAt = requireNonEmptyString(body.expectedModifiedAt, "expectedModifiedAt");
    // A9: expectedRevision is mandatory in Folio layer.
    const expectedRevision = requireNonEmptyString(body.expectedRevision, "expectedRevision");
    const { adapter, target } = resolveWorkspaceToolsContext(opts, c.req.param("id"), expectedRunId);
    const written = await adapter.writeFile(target, {
      path: safePath,
      content: body.content,
      expectedModifiedAt,
      expectedRevision,
    });
    return c.json(written, 200);
  });

  app.get("/api/tasks/:id/workspace/git/diff", async (c) => {
    requireHuman(c, opts.store);
    c.header("Cache-Control", "no-store");
    const mode = parseDiffMode(c.req.query("mode"));
    const ignoreWhitespace = parseBooleanQuery(c.req.query("ignoreWhitespace"), "ignoreWhitespace") ?? false;
    const { adapter, target } = resolveWorkspaceToolsContext(
      opts,
      c.req.param("id"),
      optionalQueryRunId(c.req.query("runId")),
    );
    const diff = await adapter.getGitDiff(target, { mode, ignoreWhitespace });
    return c.json(diff, 200);
  });
}
