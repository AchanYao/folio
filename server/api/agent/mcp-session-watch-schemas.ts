import { SESSION_WATCH_TOOLS, type SessionWatchToolName } from "@shared/dto/session-watches.js";
import type { FolioActor, SessionWatchActor } from "../../actors.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import { httpError } from "../../errors.js";

const SESSION_WATCH_TOOL_SET: ReadonlySet<string> = new Set(SESSION_WATCH_TOOLS);

const DISALLOWED_TARGET_KEYS = new Set([
  "agentId",
  "paseoAgentId",
  "sourceAgentId",
  "sessionId",
  "connectionId",
  "hostId",
  "serverId",
  "siteUrl",
  "baseUrl",
  "token",
]);

export function isSessionWatchTool(name: string): name is SessionWatchToolName {
  return SESSION_WATCH_TOOL_SET.has(name);
}

export function listSessionWatchToolSchemas() {
  return SESSION_WATCH_TOOLS.map((name) => sessionWatchToolSchema(name));
}

export function sessionWatchToolSchema(name: SessionWatchToolName) {
  if (name === "subscribe_task") {
    return {
      name,
      description: "Subscribe this verified interactive Paseo session to notifications for an existing Folio task. Returns current progress immediately; does not modify the task, attach to a workflow stage, or grant approval/execution permissions.",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Existing Folio task ID to subscribe to." },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
    };
  }
  if (name === "list_task_subscriptions") {
    return {
      name,
      description: "List active Folio task notification subscriptions belonging strictly to this verified interactive Paseo session.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    };
  }
  return {
    name,
    description: "Unsubscribe this verified interactive Paseo session from notifications for one Folio task. Affects only this session.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Folio task ID to unsubscribe from." },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  };
}

export function assertNoDisallowedWatchFields(args: Record<string, unknown>, allowedKeys: readonly string[]): void {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(args)) {
    if (DISALLOWED_TARGET_KEYS.has(key)) {
      throw httpError(400, "bad_field", "agent.session_watch_disallowed_field", { field: key });
    }
    if (!allowed.has(key)) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: key });
    }
  }
}

export function requireSessionWatchActor(
  watchActor: SessionWatchActor | undefined,
  actor: FolioActor | undefined,
): SessionWatchActor {
  if (watchActor) return watchActor;
  if (actor?.kind === "agent") {
    throw httpError(403, "session_identity_unverified", "agent.session_identity_unverified");
  }
  throw httpError(403, "forbidden", "agent.tool_forbidden");
}

export async function callSessionWatchTool(
  service: SessionWatchService | undefined,
  watchActor: SessionWatchActor | undefined,
  actor: FolioActor | undefined,
  name: SessionWatchToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  const verified = requireSessionWatchActor(watchActor, actor);
  if (!service) {
    throw httpError(500, "internal", "http.internal");
  }
  if (name === "list_task_subscriptions") {
    assertNoDisallowedWatchFields(args, []);
    return service.listSubscriptions(verified);
  }
  assertNoDisallowedWatchFields(args, ["taskId"]);
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) {
    throw httpError(400, "bad_field", "field.required", { label: "taskId" });
  }
  if (name === "subscribe_task") {
    return service.subscribeTask(verified, taskId);
  }
  return service.unsubscribeTask(verified, taskId);
}
