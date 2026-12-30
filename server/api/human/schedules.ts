import type { Hono } from "hono";
import type { FolioStore } from "../../store/index.js";
import { httpError } from "../../errors.js";
import { buildTaskRow } from "../../domain/tasks/factory.js";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { readJsonObject } from "../../http-body.js";
import { optionalText, text } from "../../http/validate.js";
import { LEGACY_LANGUAGE } from "../../i18n.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { attachImportedTasks, confirmScheduleRunTask, previewScheduleRunTask } from "../../paseo/schedule-import.js";
import type { ScheduleCreateInput, ScheduleUpdateInput } from "../../paseo/schedule-session.js";
import { splitProviderModel } from "../../paseo/schedule-session.js";
import { requireHuman, type AppEnv } from "./context.js";

const CRON_MACRO = /^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/;
const CRON_FIELD = /^[\d*A-Za-z?,/-]+$/;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const AGENT_GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const NEW_AGENT_FIELDS = ["provider", "cwd", "modeId", "thinkingOptionId", "isolation", "archiveOnFinish"] as const;

export function mountHumanSchedulesApi(
  app: Hono<AppEnv>,
  opts: { store: FolioStore; bridge: PaseoBridge },
): void {
  app.get("/api/schedules", async (c) => {
    requireHuman(c, opts.store);
    const connectionId = empty(c.req.query("connectionId"));
    if (connectionId) requireConnection(opts.store, connectionId);
    const reqLang = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    const lang = reqLang.language === "en" ? "en" : "zh";
    return c.json({ hosts: await opts.bridge.listAllSchedules(connectionId, lang, reqLang.explicit) });
  });

  app.get("/api/connections/:id/schedules", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedules: await opts.bridge.listHostSchedules(c.req.param("id")) });
  });

  app.post("/api/connections/:id/schedules", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    rejectMcp(body);
    const cron = readCron(body, true);
    if (!cron) throw httpError(400, "bad_field", "schedule.cron_empty");
    const input: ScheduleCreateInput = {
      prompt: text(body.prompt, "提示词", 1, 20000),
      cadence: { type: "cron", expression: cron.expression, ...(cron.timezone ? { timezone: cron.timezone } : {}) },
      target: readCreateTarget(body),
      ...(optionalText(body.name, "名称", 80) ? { name: optionalText(body.name, "名称", 80) } : {}),
      ...(positive(body.maxRuns) ? { maxRuns: positive(body.maxRuns) } : {}),
      ...(body.expiresAt === undefined || body.expiresAt === "" ? {} : { expiresAt: iso(body.expiresAt) }),
      ...(body.runOnCreate === undefined ? {} : { runOnCreate: flag(body.runOnCreate, "创建后立即运行") }),
    };
    if (body.maxRuns !== undefined && body.maxRuns !== "" && body.maxRuns !== null && !positive(body.maxRuns)) {
      throw httpError(400, "bad_field", "schedule.max_runs_positive");
    }
    const schedule = await opts.bridge.createSchedule(c.req.param("id"), input);
    return c.json({ schedule }, 201);
  });

  app.get("/api/connections/:id/schedules/:scheduleId", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.inspectSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.get("/api/connections/:id/schedules/:scheduleId/logs", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    const connectionId = c.req.param("id");
    const scheduleId = c.req.param("scheduleId");
    const runs = await opts.bridge.scheduleLogs(connectionId, scheduleId);
    return c.json({ runs: attachImportedTasks(opts.store, connectionId, scheduleId, runs) });
  });

  app.get("/api/connections/:id/schedules/:scheduleId/runs/:runId/task-preview", async (c) => {
    requireHuman(c, opts.store, true);
    requireConnection(opts.store, c.req.param("id"));
    return c.json(await previewScheduleRunTask(opts, c.req.param("id"), c.req.param("scheduleId"), c.req.param("runId")));
  });

  app.post("/api/connections/:id/schedules/:scheduleId/runs/:runId/task", async (c) => {
    const actor = requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const result = await confirmScheduleRunTask({ ...opts, buildTaskRow }, c.req.param("id"), c.req.param("scheduleId"), c.req.param("runId"), body, actor.name);
    return c.json({ created: result.created, deduplicated: result.deduplicated, task: result.task }, result.created ? 201 : 200);
  });

  app.patch("/api/connections/:id/schedules/:scheduleId", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    rejectMcp(body);
    if (present(body, "target") || present(body, "targetType") || present(body, "agentId")) {
      throw httpError(400, "bad_target", "schedule.target_immutable");
    }
    const input: ScheduleUpdateInput = {};
    if (body.name !== undefined) input.name = body.name === null ? null : text(body.name, "名称", 0, 80);
    if (body.prompt !== undefined) input.prompt = text(body.prompt, "提示词", 1, 20000);
    const cron = readCron(body, false);
    if (cron) input.cadence = { type: "cron", expression: cron.expression, ...(cron.timezone ? { timezone: cron.timezone } : {}) };
    const config: NonNullable<ScheduleUpdateInput["newAgentConfig"]> = {};
    let hasConfig = false;
    if (body.provider !== undefined) {
      const provider = splitProviderModel(text(body.provider, "模型", 1, 200), null);
      if (!provider.model) throw httpError(400, "bad_provider", "schedule.model_format");
      config.provider = provider.provider;
      config.model = provider.model;
      hasConfig = true;
    }
    if (body.modeId !== undefined) {
      config.modeId = body.modeId === null || body.modeId === "" ? null : text(body.modeId, "模式", 1, 80);
      hasConfig = true;
    }
    if (body.thinkingOptionId !== undefined) {
      config.thinkingOptionId = body.thinkingOptionId === null || body.thinkingOptionId === "" ? null : text(body.thinkingOptionId, "思考档", 1, 80);
      hasConfig = true;
    }
    if (body.isolation !== undefined) {
      config.isolation = isolationOf(body.isolation);
      hasConfig = true;
    }
    if (body.archiveOnFinish !== undefined) {
      config.archiveOnFinish = flag(body.archiveOnFinish, "完成后自动归档");
      hasConfig = true;
    }
    if (body.cwd !== undefined) {
      config.cwd = text(body.cwd, "工作目录", 1, 1000);
      hasConfig = true;
    }
    if (hasConfig) input.newAgentConfig = config;
    if (body.maxRuns !== undefined) input.maxRuns = body.maxRuns === null ? null : requiredPositive(body.maxRuns);
    if (body.expiresAt !== undefined) input.expiresAt = body.expiresAt === null || body.expiresAt === "" ? null : iso(body.expiresAt);
    const schedule = await opts.bridge.updateSchedule(c.req.param("id"), c.req.param("scheduleId"), input);
    return c.json({ schedule });
  });

  app.post("/api/connections/:id/schedules/:scheduleId/pause", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.pauseSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.post("/api/connections/:id/schedules/:scheduleId/resume", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.resumeSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.post("/api/connections/:id/schedules/:scheduleId/run-once", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    return c.json(await opts.bridge.runScheduleOnce(c.req.param("id"), c.req.param("scheduleId")));
  });

  app.delete("/api/connections/:id/schedules/:scheduleId", async (c) => {
    requireHuman(c, opts.store);
    requireConnection(opts.store, c.req.param("id"));
    await opts.bridge.deleteSchedule(c.req.param("id"), c.req.param("scheduleId"));
    return c.json({ ok: true });
  });
}

function requireConnection(store: FolioStore, id: string): void {
  const row = store.connections.getConnection(id);
  if (!row) throw httpError(404, "not_found", "connection.not_found");
  if (row.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
}

function rejectMcp(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) rejectMcp(item);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "mcpServers") throw httpError(400, "mcp_injection_disabled", "schedule.mcp_injection_disabled");
    rejectMcp(child);
  }
}

function present(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

function readCreateTarget(body: Record<string, unknown>): ScheduleCreateInput["target"] {
  if (present(body, "agentId") || present(body, "targetType")) {
    throw httpError(400, "bad_target", "schedule.target_top_level_fields");
  }
  if (!present(body, "target")) return newAgentTarget(body);
  const target = body.target;
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw httpError(400, "bad_target", "schedule.target_format");
  }
  const record = target as Record<string, unknown>;
  if (record.type === "agent") {
    if (NEW_AGENT_FIELDS.some((key) => present(body, key))) {
      throw httpError(400, "bad_target", "schedule.target_existing_fields");
    }
    if (typeof record.agentId !== "string" || !AGENT_GUID.test(record.agentId)) {
      throw httpError(400, "bad_target", "schedule.target_guid");
    }
    return { type: "agent", agentId: record.agentId };
  }
  if (record.type === "new-agent") {
    if (NEW_AGENT_FIELDS.some((key) => present(body, key))) {
      throw httpError(400, "bad_target", "schedule.target_new_fields");
    }
    const config = record.config;
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw httpError(400, "bad_target", "schedule.target_config_required");
    }
    return { type: "new-agent", config: newAgentConfig(config as Record<string, unknown>, body.name) };
  }
  throw httpError(400, "bad_target", "schedule.target_unsupported");
}

function newAgentTarget(body: Record<string, unknown>): ScheduleCreateInput["target"] {
  return { type: "new-agent", config: newAgentConfig(body, body.name) };
}

function newAgentConfig(source: Record<string, unknown>, scheduleName: unknown): Extract<ScheduleCreateInput["target"], { type: "new-agent" }>["config"] {
  const provider = splitProviderModel(text(source.provider, "模型", 1, 200), null);
  if (!provider.model) throw httpError(400, "bad_provider", "schedule.model_format");
  const title = optionalText(source.title, "名称", 80) ?? optionalText(scheduleName, "名称", 80);
  return {
    provider: provider.provider,
    model: provider.model,
    cwd: text(source.cwd, "工作目录", 1, 1000),
    ...(optionalText(source.modeId, "模式", 80) ? { modeId: optionalText(source.modeId, "模式", 80) } : {}),
    ...(optionalText(source.thinkingOptionId, "思考档", 80) ? { thinkingOptionId: optionalText(source.thinkingOptionId, "思考档", 80) } : {}),
    ...(source.archiveOnFinish === undefined ? {} : { archiveOnFinish: flag(source.archiveOnFinish, "完成后自动归档") }),
    ...(source.isolation === undefined ? {} : { isolation: isolationOf(source.isolation) }),
    ...(title ? { title } : {}),
  };
}

function readCron(body: Record<string, unknown>, required: boolean): { expression: string; timezone?: string } | undefined {
  if (body.cadence !== undefined && body.timezone !== undefined) {
    throw httpError(400, "bad_cadence", "schedule.cadence_timezone_top_level");
  }
  if (body.cron !== undefined && typeof body.cron !== "string") {
    throw httpError(400, "bad_cadence", "schedule.cron_string");
  }
  if (body.cadence === undefined && body.cron === undefined && body.timezone !== undefined) {
    throw httpError(400, "bad_cadence", "schedule.timezone_change_needs_cron");
  }
  const hasCadence = Object.prototype.hasOwnProperty.call(body, "cadence");
  const hasCron = Object.prototype.hasOwnProperty.call(body, "cron");
  if (hasCadence && hasCron) throw httpError(400, "bad_field", "schedule.cadence_and_cron");
  if (hasCadence) {
    const cadence = body.cadence;
    if (!cadence || typeof cadence !== "object" || Array.isArray(cadence)) {
      throw httpError(400, "bad_field", "schedule.cadence_shape");
    }
    const zoneValue = "timezone" in cadence ? cadence.timezone : undefined;
    if (zoneValue !== undefined && typeof zoneValue !== "string") {
      throw httpError(400, "bad_field", "schedule.timezone_string");
    }
    if (!("type" in cadence) || cadence.type !== "cron") throw httpError(400, "bad_field", "schedule.cadence_type");
    if (!("expression" in cadence) || typeof cadence.expression !== "string") {
      throw httpError(400, "bad_field", "schedule.cron_empty");
    }
    const timezone = typeof zoneValue === "string" && zoneValue.trim() !== "" ? timezoneOf(zoneValue) : undefined;
    return { expression: cronOf(cadence.expression), ...(timezone ? { timezone } : {}) };
  }
  if (Object.prototype.hasOwnProperty.call(body, "timezone") && body.timezone !== undefined && typeof body.timezone !== "string") {
    throw httpError(400, "bad_field", "schedule.timezone_string");
  }
  const expression = typeof body.cron === "string" ? body.cron : undefined;
  const zoneRaw = typeof body.timezone === "string" ? body.timezone : undefined;
  if (expression === undefined && (zoneRaw === undefined || zoneRaw.trim() === "")) {
    if (required) throw httpError(400, "bad_field", "schedule.cron_empty");
    return undefined;
  }
  if (expression === undefined) throw httpError(400, "bad_field", "schedule.timezone_update_needs_cron");
  const timezone = zoneRaw === undefined || zoneRaw.trim() === "" ? undefined : timezoneOf(zoneRaw);
  return { expression: cronOf(expression), ...(timezone ? { timezone } : {}) };
}

function cronOf(value: string): string {
  const expression = value.trim();
  if (!expression || expression.length > 200) throw httpError(400, "bad_cron", "schedule.cron_length");
  if (CRON_MACRO.test(expression)) return expression;
  const parts = expression.split(/\s+/);
  if ((parts.length !== 5 && parts.length !== 6) || parts.some((part) => !CRON_FIELD.test(part))) {
    throw httpError(400, "bad_cron", "schedule.cron_shape");
  }
  return expression;
}

function timezoneOf(value: string): string {
  const zone = value.trim();
  if (!zone || zone.length > 80) throw httpError(400, "bad_timezone", "schedule.timezone_iana");
  try {
    Intl.DateTimeFormat("en-US", { timeZone: zone }).format();
  } catch {
    throw httpError(400, "bad_timezone", "schedule.timezone_iana");
  }
  return zone;
}

function iso(value: unknown): string {
  const textValue = text(value, "过期时间", 1, 40);
  if (!ISO_8601.test(textValue) || Number.isNaN(Date.parse(textValue))) throw httpError(400, "bad_time", "schedule.expiry_iso");
  return textValue;
}

function isolationOf(value: unknown): "local" | "worktree" {
  if (value !== "local" && value !== "worktree") throw httpError(400, "bad_field", "schedule.isolation_invalid");
  return value;
}

function flag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value;
}

const MAX_RUNS_LIMIT = 1_000_000;

function positive(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_RUNS_LIMIT) return undefined;
  return value;
}

function requiredPositive(value: unknown): number {
  const parsed = positive(value);
  if (!parsed) throw httpError(400, "bad_field", "schedule.max_runs_positive");
  return parsed;
}

function empty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
