import {
  SESSION_WATCH_TOOLS,
  type SessionWatchTargetInput,
  type SessionWatchToolName,
} from "@shared/dto/session-watches.js";
import type { DeskAgentActor, FolioActor } from "../../actors.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import { assertExactAllowedKeys } from "../../domain/session-watch-canonical.js";
import type { TargetSourceHeaders } from "../../domain/session-watch-target.js";
import { httpError } from "../../errors.js";

const SESSION_WATCH_TOOL_SET: ReadonlySet<string> = new Set(SESSION_WATCH_TOOLS);

const SUBSCRIBE_KEYS = new Set(["taskId", "paseoAgentId", "serverId", "connectionId"]);
const LIST_KEYS = new Set(["paseoAgentId", "serverId", "connectionId"]);

export function isSessionWatchTool(name: string): name is SessionWatchToolName {
  return SESSION_WATCH_TOOL_SET.has(name);
}

export function listSessionWatchToolSchemas() {
  return SESSION_WATCH_TOOLS.map((name) => sessionWatchToolSchema(name));
}

export function sessionWatchToolSchema(name: SessionWatchToolName) {
  const targetProps = {
    paseoAgentId: { type: "string", description: "Optional explicit full target interactive Paseo session ID. When any target field is provided, environment source headers are ignored and paseoAgentId is required." },
    serverId: { type: "string", description: "Optional explicit Paseo host serverId to disambiguate the target session." },
    connectionId: { type: "string", description: "Optional explicit Folio connectionId to disambiguate multiple connection aliases pointing to the same host." },
  };
  if (name === "subscribe_task") {
    return {
      name,
      description: "Subscribe an interactive Paseo session to notifications for an existing Folio task. Defaults to x-folio-source-agent-id when all explicit target fields are omitted. Requires session_watches:write and may notify/wake another interactive session when explicitly targeted. Returns minimal progress only.",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Existing Folio task ID to subscribe to (always required; never defaulted from stage context headers)." },
          ...targetProps,
        },
        required: ["taskId"],
        additionalProperties: false,
      },
    };
  }
  if (name === "list_task_subscriptions") {
    return {
      name,
      description: "List active manual Folio task notification subscriptions created by this API token for the target interactive Paseo session.",
      inputSchema: {
        type: "object",
        properties: { ...targetProps },
        additionalProperties: false,
      },
    };
  }
  return {
    name,
    description: "Unsubscribe this API token's manual notification subscription for one Folio task on the target interactive Paseo session. Works offline and never wakes the recipient.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Folio task ID to unsubscribe from (always required; never defaulted from stage context headers)." },
        ...targetProps,
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  };
}

function readTarget(args: Record<string, unknown>): SessionWatchTargetInput {
  const target: SessionWatchTargetInput = {};
  if (args.paseoAgentId !== undefined) target.paseoAgentId = args.paseoAgentId as string;
  if (args.serverId !== undefined) target.serverId = args.serverId as string;
  if (args.connectionId !== undefined) target.connectionId = args.connectionId as string;
  return target;
}

export function requireSessionWatchDeskActor(actor: FolioActor | undefined): DeskAgentActor {
  if (!actor || actor.kind !== "agent") {
    throw httpError(403, "forbidden", "agent.tool_forbidden");
  }
  return actor;
}

export async function callSessionWatchTool(
  service: SessionWatchService | undefined,
  actor: FolioActor | undefined,
  name: SessionWatchToolName,
  args: Record<string, unknown>,
  headers?: TargetSourceHeaders,
): Promise<unknown> {
  const desk = requireSessionWatchDeskActor(actor);
  if (!service) {
    throw httpError(500, "internal", "http.internal");
  }
  if (name === "list_task_subscriptions") {
    assertExactAllowedKeys(args, LIST_KEYS);
    return service.listSubscriptions(desk, readTarget(args), headers);
  }
  assertExactAllowedKeys(args, SUBSCRIBE_KEYS);
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) {
    throw httpError(400, "bad_field", "field.required", { label: "taskId" });
  }
  if (name === "subscribe_task") {
    return service.subscribeTask(desk, taskId, readTarget(args), headers);
  }
  return service.unsubscribeTask(desk, taskId, readTarget(args), headers);
}
