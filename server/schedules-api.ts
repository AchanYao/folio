import type { Context, Hono } from "hono";
import type { DeskStore } from "./db.js";
import { HttpError } from "./errors.js";
import { MAX_JSON_BYTES } from "@shared/types.js";
import { readJsonObject } from "./http-body.js";
import type { PaseoBridge } from "./paseo/bridge.js";
import { attachImportedTasks, confirmScheduleRunTask, previewScheduleRunTask } from "./paseo/schedule-import.js";
import type { ScheduleCreateInput, ScheduleUpdateInput } from "./paseo/schedule-session.js";
import { splitProviderModel } from "./paseo/schedule-session.js";

const CRON_MACRO = /^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/;
const CRON_FIELD = /^[\d*A-Za-z?,/-]+$/;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function mountScheduleApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: { store: DeskStore; bridge: PaseoBridge },
  human: (c: Context<E>, forceWriteChecks?: boolean) => { name: string },
): void {
  app.get("/api/schedules", async (c) => {
    human(c);
    const connectionId = empty(c.req.query("connectionId"));
    if (connectionId && !opts.store.getConnection(connectionId)) throw new HttpError(404, "not_found", "连接不存在。");
    return c.json({ hosts: await opts.bridge.listAllSchedules(connectionId) });
  });

  app.get("/api/connections/:id/schedules", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedules: await opts.bridge.listHostSchedules(c.req.param("id")) });
  });

  app.post("/api/connections/:id/schedules", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    rejectMcp(body);
    const cron = readCron(body, true);
    if (!cron) throw new HttpError(400, "bad_field", "Cron 表达式不能为空。");
    const provider = splitProviderModel(text(body.provider, "模型", 1, 200), null);
    if (!provider.model) throw new HttpError(400, "bad_provider", "模型需要是 provider/model。");
    const input: ScheduleCreateInput = {
      prompt: text(body.prompt, "提示词", 1, 20000),
      cadence: { type: "cron", expression: cron.expression, ...(cron.timezone ? { timezone: cron.timezone } : {}) },
      target: {
        type: "new-agent",
        config: {
          provider: provider.provider,
          model: provider.model,
          cwd: text(body.cwd, "工作目录", 1, 1000),
          ...(optionalText(body.modeId, "模式", 80) ? { modeId: optionalText(body.modeId, "模式", 80) } : {}),
          ...(optionalText(body.thinkingOptionId, "思考档", 80) ? { thinkingOptionId: optionalText(body.thinkingOptionId, "思考档", 80) } : {}),
          ...(body.archiveOnFinish === undefined ? {} : { archiveOnFinish: flag(body.archiveOnFinish, "完成后自动归档") }),
          ...(body.isolation === undefined ? {} : { isolation: isolationOf(body.isolation) }),
          ...(optionalText(body.name, "名称", 80) ? { title: optionalText(body.name, "名称", 80) } : {}),
        },
      },
      ...(optionalText(body.name, "名称", 80) ? { name: optionalText(body.name, "名称", 80) } : {}),
      ...(positive(body.maxRuns) ? { maxRuns: positive(body.maxRuns) } : {}),
      ...(body.expiresAt === undefined || body.expiresAt === "" ? {} : { expiresAt: iso(body.expiresAt) }),
      ...(body.runOnCreate === undefined ? {} : { runOnCreate: flag(body.runOnCreate, "创建后立即运行") }),
    };
    if (body.maxRuns !== undefined && body.maxRuns !== "" && body.maxRuns !== null && !positive(body.maxRuns)) {
      throw new HttpError(400, "bad_field", "最大运行次数需要是正整数。");
    }
    const schedule = await opts.bridge.createSchedule(c.req.param("id"), input);
    return c.json({ schedule }, 201);
  });

  app.get("/api/connections/:id/schedules/:scheduleId", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.inspectSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.get("/api/connections/:id/schedules/:scheduleId/logs", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    const connectionId = c.req.param("id");
    const scheduleId = c.req.param("scheduleId");
    const runs = await opts.bridge.scheduleLogs(connectionId, scheduleId);
    return c.json({ runs: attachImportedTasks(opts.store, connectionId, scheduleId, runs) });
  });

  app.get("/api/connections/:id/schedules/:scheduleId/runs/:runId/task-preview", async (c) => {
    human(c, true);
    requireConnection(opts.store, c.req.param("id"));
    return c.json(await previewScheduleRunTask(opts, c.req.param("id"), c.req.param("scheduleId"), c.req.param("runId")));
  });

  app.post("/api/connections/:id/schedules/:scheduleId/runs/:runId/task", async (c) => {
    const actor = human(c);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const result = await confirmScheduleRunTask(opts, c.req.param("id"), c.req.param("scheduleId"), c.req.param("runId"), body, actor.name);
    return c.json({ created: result.created, deduplicated: result.deduplicated, task: result.task }, result.created ? 201 : 200);
  });

  app.patch("/api/connections/:id/schedules/:scheduleId", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    rejectMcp(body);
    const input: ScheduleUpdateInput = {};
    if (body.name !== undefined) input.name = body.name === null ? null : text(body.name, "名称", 0, 80);
    if (body.prompt !== undefined) input.prompt = text(body.prompt, "提示词", 1, 20000);
    const cron = readCron(body, false);
    if (cron) input.cadence = { type: "cron", expression: cron.expression, ...(cron.timezone ? { timezone: cron.timezone } : {}) };
    const config: NonNullable<ScheduleUpdateInput["newAgentConfig"]> = {};
    let hasConfig = false;
    if (body.provider !== undefined) {
      const provider = splitProviderModel(text(body.provider, "模型", 1, 200), null);
      if (!provider.model) throw new HttpError(400, "bad_provider", "模型需要是 provider/model。");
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
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.pauseSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.post("/api/connections/:id/schedules/:scheduleId/resume", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    return c.json({ schedule: await opts.bridge.resumeSchedule(c.req.param("id"), c.req.param("scheduleId")) });
  });

  app.post("/api/connections/:id/schedules/:scheduleId/run-once", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    return c.json(await opts.bridge.runScheduleOnce(c.req.param("id"), c.req.param("scheduleId")));
  });

  app.delete("/api/connections/:id/schedules/:scheduleId", async (c) => {
    human(c);
    requireConnection(opts.store, c.req.param("id"));
    await opts.bridge.deleteSchedule(c.req.param("id"), c.req.param("scheduleId"));
    return c.json({ ok: true });
  });
}

function requireConnection(store: DeskStore, id: string): void {
  if (!store.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
}

function rejectMcp(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) rejectMcp(item);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "mcpServers") throw new HttpError(400, "mcp_injection_disabled", "定时任务不接受注入 MCP。");
    rejectMcp(child);
  }
}

function readCron(body: Record<string, unknown>, required: boolean): { expression: string; timezone?: string } | undefined {
  if (body.cadence !== undefined && body.timezone !== undefined) {
    throw new HttpError(400, "bad_cadence", "不能同时传 cadence 和顶层 timezone，请把 timezone 放在 cadence 内。");
  }
  if (body.cron !== undefined && typeof body.cron !== "string") {
    throw new HttpError(400, "bad_cadence", "cron 需要是字符串。");
  }
  if (body.cadence === undefined && body.cron === undefined && body.timezone !== undefined) {
    throw new HttpError(400, "bad_cadence", "修改时区必须附带 Cron 表达式。");
  }
  const hasCadence = Object.prototype.hasOwnProperty.call(body, "cadence");
  const hasCron = Object.prototype.hasOwnProperty.call(body, "cron");
  if (hasCadence && hasCron) throw new HttpError(400, "bad_field", "cadence 和 cron 不能同时提交。");
  if (hasCadence) {
    const cadence = body.cadence;
    if (!cadence || typeof cadence !== "object" || Array.isArray(cadence)) {
      throw new HttpError(400, "bad_field", "cadence 需要是 { type: 'cron', expression }。");
    }
    const zoneValue = "timezone" in cadence ? cadence.timezone : undefined;
    if (zoneValue !== undefined && typeof zoneValue !== "string") {
      throw new HttpError(400, "bad_field", "时区需要是文字。");
    }
    if (!("type" in cadence) || cadence.type !== "cron") throw new HttpError(400, "bad_field", "cadence.type 只能是 cron。");
    if (!("expression" in cadence) || typeof cadence.expression !== "string") {
      throw new HttpError(400, "bad_field", "Cron 表达式不能为空。");
    }
    const timezone = typeof zoneValue === "string" && zoneValue.trim() !== "" ? timezoneOf(zoneValue) : undefined;
    return { expression: cronOf(cadence.expression), ...(timezone ? { timezone } : {}) };
  }
  if (Object.prototype.hasOwnProperty.call(body, "timezone") && body.timezone !== undefined && typeof body.timezone !== "string") {
    throw new HttpError(400, "bad_field", "时区需要是文字。");
  }
  const expression = typeof body.cron === "string" ? body.cron : undefined;
  const zoneRaw = typeof body.timezone === "string" ? body.timezone : undefined;
  if (expression === undefined && (zoneRaw === undefined || zoneRaw.trim() === "")) {
    if (required) throw new HttpError(400, "bad_field", "Cron 表达式不能为空。");
    return undefined;
  }
  if (expression === undefined) throw new HttpError(400, "bad_field", "更新时区时需要同时给出 Cron 表达式。");
  const timezone = zoneRaw === undefined || zoneRaw.trim() === "" ? undefined : timezoneOf(zoneRaw);
  return { expression: cronOf(expression), ...(timezone ? { timezone } : {}) };
}

function cronOf(value: string): string {
  const expression = value.trim();
  if (!expression || expression.length > 200) throw new HttpError(400, "bad_cron", "Cron 表达式需要是 1 到 200 个字符。");
  if (CRON_MACRO.test(expression)) return expression;
  const parts = expression.split(/\s+/);
  if ((parts.length !== 5 && parts.length !== 6) || parts.some((part) => !CRON_FIELD.test(part))) {
    throw new HttpError(400, "bad_cron", "Cron 需要是 5 段表达式，或标准 cron（6 段、@daily 这类别名）。");
  }
  return expression;
}

function timezoneOf(value: string): string {
  const zone = value.trim();
  if (!zone || zone.length > 80) throw new HttpError(400, "bad_timezone", "时区需要是合法的 IANA 名称。");
  try {
    Intl.DateTimeFormat("en-US", { timeZone: zone }).format();
  } catch {
    throw new HttpError(400, "bad_timezone", "时区需要是合法的 IANA 名称。");
  }
  return zone;
}

function iso(value: unknown): string {
  const textValue = text(value, "过期时间", 1, 40);
  if (!ISO_8601.test(textValue) || Number.isNaN(Date.parse(textValue))) throw new HttpError(400, "bad_time", "过期时间需要是 ISO-8601。");
  return textValue;
}

function isolationOf(value: unknown): "local" | "worktree" {
  if (value !== "local" && value !== "worktree") throw new HttpError(400, "bad_field", "隔离方式只能是 local 或 worktree。");
  return value;
}

function flag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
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
  if (!parsed) throw new HttpError(400, "bad_field", "最大运行次数需要是正整数。");
  return parsed;
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return text(value, label, 1, max);
}

function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", min === 0 ? `${label}不能为空。` : `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}

function empty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
