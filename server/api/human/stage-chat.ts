import type { Hono } from "hono";
import type { ChatBinding, ChatFrame } from "@shared/dto/stage-chat.js";
import { isOpenStageRunStatus } from "@shared/vocab.js";
import type { DriverStreamAdapter, DriverTimelineQuery } from "../../domain/ports/execution-driver.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { httpError } from "../../errors.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { requireHuman, requireTask, type AppEnv } from "./context.js";
import { parseTimelineCursor, parseTimelineDirection, parseTimelineLimit, sseFrameStream } from "./sse-frame-stream.js";
import { mountStageChatSend } from "./stage-chat-send.js";

export type StageChatApiOptions = {
  store: FolioStore;
  bridge: PaseoBridge;
  engine: WorkflowEngine;
};

function resolveRun(store: FolioStore, taskId: string, runId: string): { task: TaskRow; run: StageRunRow } {
  const task = requireTask(store, taskId);
  const run = store.runs.getStageRun(runId);
  if (!run || run.task_id !== task.id) throw httpError(404, "not_found", "stage_run.not_found");
  return { task, run };
}

function streamAdapter(opts: StageChatApiOptions, run: StageRunRow): DriverStreamAdapter {
  const driver = opts.engine.driver(run.driver_type ?? "paseo");
  if (run.kind !== "agent" || !driver.capabilities.interactiveChat || !driver.streams) {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }
  return driver.streams;
}

function bindingForRun(run: StageRunRow): ChatBinding | null {
  if (!run.connection_id || !run.paseo_agent_id) return null;
  return { connectionId: run.connection_id, endpointGeneration: run.paseo_endpoint_generation ?? 0, agentId: run.paseo_agent_id };
}

function sameRunBinding(run: StageRunRow, binding: ChatBinding): boolean {
  return run.connection_id === binding.connectionId
    && (run.paseo_endpoint_generation ?? 0) === binding.endpointGeneration
    && run.paseo_agent_id === binding.agentId;
}

function runBindingCurrent(store: FolioStore, run: StageRunRow, taskId: string, binding: ChatBinding): boolean {
  if (!store.db.open) return false;
  const current = store.runs.getStageRun(run.id);
  return current !== null && current.task_id === taskId && sameRunBinding(current, binding);
}

async function* closedFrameStream(binding: ChatBinding, reason: string): AsyncIterable<ChatFrame> {
  yield { ...binding, recoveryVersion: 1, type: "closed", reason } as ChatFrame;
}

export function mountHumanStageChatApi(app: Hono<AppEnv>, opts: StageChatApiOptions): void {
  app.get("/api/tasks/:id/runs/:runId/timeline", async (c) => {
    requireHuman(c, opts.store);
    const { task, run } = resolveRun(opts.store, c.req.param("id"), c.req.param("runId"));
    const streams = streamAdapter(opts, run);
    const direction = parseTimelineDirection(c.req.query("direction"));
    const limit = parseTimelineLimit(c.req.query("limit"));
    const cursor = parseTimelineCursor(c.req.query("epoch"), c.req.query("seq"), "epoch", "seq");
    if (direction !== "tail" && !cursor) throw httpError(400, "bad_field", "field.required", { label: "cursor" });
    const binding = bindingForRun(run);
    if (!binding) return c.json({ available: false, reason: "binding_missing", entries: [] }, 200);
    const query: DriverTimelineQuery = { direction, limit, ...(direction !== "tail" && cursor ? { cursor } : {}) };
    const timeline = await streams.readTimeline({ binding, query });
    if (!runBindingCurrent(opts.store, run, task.id, binding)) {
      return c.json({ available: false, reason: "run_changed", entries: [] }, 200);
    }
    return c.json(timeline, 200);
  });

  app.get("/api/tasks/:id/runs/:runId/stream", (c) => {
    requireHuman(c, opts.store);
    const { task, run } = resolveRun(opts.store, c.req.param("id"), c.req.param("runId"));
    const streams = streamAdapter(opts, run);
    const after = parseTimelineCursor(c.req.query("afterEpoch"), c.req.query("afterSeq"), "afterEpoch", "afterSeq");
    const binding = bindingForRun(run);
    const frameBinding = binding ?? {
      connectionId: run.connection_id ?? "",
      endpointGeneration: run.paseo_endpoint_generation ?? 0,
      agentId: run.paseo_agent_id ?? "",
    };
    const isCurrentRun = (): boolean => {
      if (!opts.store.db.open) return false;
      const currentTask = opts.store.tasks.getTask(task.id);
      if (!currentTask || currentTask.current_run_id !== run.id) return false;
      const currentRun = opts.store.runs.getStageRun(run.id);
      return currentRun !== null
        && currentRun.task_id === task.id
        && isOpenStageRunStatus(currentRun.status)
        && (binding === null || sameRunBinding(currentRun, binding));
    };
    if (!isCurrentRun()) {
      return sseFrameStream(opts.store, c.req.raw.signal, () => closedFrameStream(frameBinding, "run_inactive"));
    }
    if (!binding) {
      return sseFrameStream(opts.store, c.req.raw.signal, () => closedFrameStream(frameBinding, "binding_missing"));
    }
    const listeners = new Set<() => void>();
    const unsubscribeTask = opts.store.onTaskChange((taskIds) => {
      if (!taskIds.includes(task.id)) return;
      for (const listener of [...listeners]) listener();
    });
    return sseFrameStream(
      opts.store,
      c.req.raw.signal,
      (signal) => streams.openTimelineStream({
        binding,
        after,
        isCurrentRun,
        onCurrentRunChanged: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        signal,
      }),
      unsubscribeTask,
    );
  });

  mountStageChatSend(app, opts);
}
